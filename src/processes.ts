/** Child processes stopped together with everything they start. */
import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** A command launched through an `Execution`. */
export interface ExecutionCommand {
  kind: "agent" | "check";
  bin: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

/** How a command launched through `runCommand()` ended. */
export type CommandOutcome =
  | { kind: "exit"; code: number | null; timedOut: boolean }
  | { kind: "error"; error: Error };

export interface RunCommandOptions {
  command: ExecutionCommand;
  signal?: AbortSignal;
  timeoutMs?: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

/** Only agent and check commands use the project environment. Git stays on the host. */
export interface Execution {
  /** Shared scratch space when the agent sees different paths than the host. */
  tasks?: { host: string; guest: string };
  /** Stop a launched command, including any escaped descendants. */
  stop?(child: ChildProcess): Promise<void> | void;
  /**
   * Stop any work left behind after an agent call times out, such as detached or guest processes.
   * Returns `false` when the host could not contain every launched command and the checkout must
   * be isolated before continuing.
   */
  recoverAfterTimeout?(): Promise<boolean | void>;
  /** Finish removing a disposable environment before discarding interrupted edits. */
  close?(): Promise<void>;
  /** Distinguish a failed project check from a failed execution transport. */
  checkResult?(code: number | null, stderr: string): { code: number; stderr: string };
  launch(command: ExecutionCommand): ReturnType<typeof spawnGroup>;
}

/** How long a process group has to stop after SIGTERM before it's killed. */
export const KILL_AFTER_MS = 2000;

const RECOVER_TIMEOUT_MS = 10_000;
const RECOVER_POLL_MS = 25;
const PROC_BATCH_SIZE = 32;
const SYSTEMD_SCOPE_ARGS = ["--user", "--scope", "--quiet", "--collect", "--expand-environment=no"];

export interface ProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
  start: string;
  zombie: boolean;
  tagged: boolean;
}

export interface HostExecutionOptions {
  /** `"auto"` uses OS cgroup containment when available; `"none"` disables it (mainly for tests). */
  containment?: "auto" | "none";
  /** Injected for tests. */
  listProcesses?: (envKey: string) => Promise<ProcessInfo[]>;
  /** Injected for tests. */
  recoverTimeoutMs?: number;
  /** Injected for tests. */
  stopUnit?: (unit: string, timeoutMs: number) => Promise<void>;
}

/**
 * Host execution that contains commands in a Linux user systemd scope when available so even
 * double-forked, env-cleared descendants can be killed on timeout. Where OS containment is
 * unavailable, it tracks tagged and observed descendants best-effort and reports uncontained
 * runs from `recoverAfterTimeout()` so the caller can isolate the checkout.
 */
export class HostExecution implements Execution {
  readonly #envKey = `AUTOREVIEW_EXECUTION_${randomBytes(16).toString("hex")}`;
  readonly #containment: "auto" | "none";
  readonly #listProcesses: (envKey: string) => Promise<ProcessInfo[]>;
  readonly #recoverTimeoutMs: number;
  readonly #stopUnitScope: (unit: string, timeoutMs: number) => Promise<void>;
  #systemd?: boolean;
  #units = new Set<string>();
  #childUnits = new WeakMap<ChildProcess, string>();
  #launchedUncontained = false;
  #uncontained = false;
  #tracked = new Map<number, string>();
  #exited = new WeakMap<ChildProcess, Promise<void>>();
  #closed = new WeakSet<ChildProcess>();
  #stopping = new WeakMap<ChildProcess, Promise<void>>();
  #capturing = new Set<Promise<void>>();
  #captureError?: unknown;
  #recovering?: Promise<boolean>;

  constructor(options: HostExecutionOptions = {}) {
    this.#containment = options.containment ?? "auto";
    this.#listProcesses = options.listProcesses ?? listProcesses;
    this.#recoverTimeoutMs = options.recoverTimeoutMs ?? RECOVER_TIMEOUT_MS;
    this.#stopUnitScope = options.stopUnit ?? stopSystemdUnit;
  }

  /** Whether this host can contain launched commands in a cgroup scope. */
  get contained(): boolean {
    return this.#useSystemd();
  }

  launch({
    bin,
    args,
    cwd,
    env,
  }: Parameters<Execution["launch"]>[0]): ChildProcessWithoutNullStreams {
    let child: ChildProcessWithoutNullStreams;
    if (this.#useSystemd(env)) {
      const unit = `autoreview-${randomBytes(8).toString("hex")}.scope`;
      this.#units.add(unit);
      child = spawnGroup(
        "systemd-run",
        [...SYSTEMD_SCOPE_ARGS, `--unit=${unit}`, "--", bin, ...args],
        { cwd, env: env ?? process.env },
      );
      this.#childUnits.set(child, unit);
    } else {
      this.#launchedUncontained = true;
      this.#uncontained = true;
      child = spawnGroup(bin, args, {
        cwd,
        env: { ...(env ?? process.env), [this.#envKey]: "1" },
      });
    }
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
    this.#exited.set(child, exited);
    child.once("close", () => this.#closed.add(child));
    return child;
  }

  stop(child: ChildProcess): Promise<void> {
    let pending = this.#stopping.get(child);
    if (!pending) {
      const unit = this.#childUnits.get(child);
      pending = unit ? this.#stopUnit(child, unit) : this.#stopUncontained(child);
      this.#stopping.set(child, pending);
    }
    return pending;
  }

  async recoverAfterTimeout(): Promise<boolean> {
    if (this.#units.size === 0 && !this.#launchedUncontained && this.#captureError === undefined) {
      return true;
    }
    await Promise.all(this.#capturing);
    return (this.#recovering ??= this.#recover().finally(() => {
      this.#recovering = undefined;
    }));
  }

  #useSystemd(env?: NodeJS.ProcessEnv): boolean {
    if (this.#containment === "none") {
      return false;
    }
    if (
      env !== undefined &&
      (env.XDG_RUNTIME_DIR !== process.env.XDG_RUNTIME_DIR ||
        env.DBUS_SESSION_BUS_ADDRESS !== process.env.DBUS_SESSION_BUS_ADDRESS)
    ) {
      return false;
    }
    return (this.#systemd ??= probeSystemd());
  }

  async #stopUnit(child: ChildProcess, unit: string): Promise<void> {
    if (!this.#closed.has(child)) {
      stopGroup(child);
    }
    await waitForExitOrGrace(this.#exited.get(child));
    try {
      await this.#stopUnitScope(unit, this.#recoverTimeoutMs);
      this.#units.delete(unit);
    } catch (error) {
      child.unref();
      throw error;
    } finally {
      destroyStdio(child, this.#closed);
    }
  }

  async #stopUncontained(child: ChildProcess): Promise<void> {
    // Record descendants before signaling so even env-clearing detached children stay tracked.
    let captureError: unknown;
    const capture =
      child.pid !== undefined && child.exitCode === null && child.signalCode === null
        ? this.#rememberDescendants(child.pid).catch((error: unknown) => {
            captureError = error;
            this.#captureError ??= error;
          })
        : Promise.resolve();
    this.#capturing.add(capture);
    try {
      await capture;
    } finally {
      this.#capturing.delete(capture);
      if (!this.#closed.has(child)) {
        stopGroup(child);
      }
    }
    await waitForExitOrGrace(this.#exited.get(child));
    try {
      await this.#recoverProcesses();
    } catch (error) {
      child.unref();
      throw error;
    } finally {
      // An escaped process we cannot identify may still hold inherited stdio open; release it.
      destroyStdio(child, this.#closed);
    }
    if (captureError !== undefined) {
      throw captureFailure(captureError);
    }
  }

  async #rememberDescendants(rootPid: number): Promise<void> {
    const processes = await this.#listProcesses(this.#envKey);
    const byPid = new Map(processes.map((info) => [info.pid, info]));
    const ancestors = ancestorsOf(byPid, process.pid);
    const root = byPid.get(rootPid);
    if (root && !root.zombie && !ancestors.has(rootPid)) {
      this.#tracked.set(root.pid, root.start);
    }
    const children = childrenByParent(processes);
    const queue = [rootPid];
    const seen = new Set<number>([rootPid]);
    while (queue.length > 0) {
      const pid = queue.pop()!;
      for (const child of children.get(pid) ?? []) {
        if (child.zombie || ancestors.has(child.pid) || seen.has(child.pid)) {
          continue;
        }
        seen.add(child.pid);
        this.#tracked.set(child.pid, child.start);
        queue.push(child.pid);
      }
    }
  }

  async #recover(): Promise<boolean> {
    for (const unit of this.#units) {
      await this.#stopUnitScope(unit, this.#recoverTimeoutMs);
      this.#units.delete(unit);
    }
    if (this.#launchedUncontained) {
      await this.#recoverProcesses();
    }
    if (this.#captureError !== undefined) {
      const cause = this.#captureError;
      this.#captureError = undefined;
      throw captureFailure(cause);
    }
    const contained = !this.#uncontained;
    this.#uncontained = false;
    return contained;
  }

  async #recoverProcesses(): Promise<void> {
    const deadline = Date.now() + this.#recoverTimeoutMs;
    for (;;) {
      const processes = await this.#listProcesses(this.#envKey);
      const { targets, protectedPgids, canSignalGroup } = findTargets(processes, this.#tracked);
      if (targets.length === 0) {
        this.#tracked.clear();
        return;
      }
      for (const target of targets) {
        this.#tracked.set(target.pid, target.start);
      }
      if (canSignalGroup) {
        const pgids = new Set<number>();
        for (const target of targets) {
          if (target.pgid > 1 && !protectedPgids.has(target.pgid)) {
            pgids.add(target.pgid);
          }
        }
        for (const pgid of pgids) {
          killProcess(-pgid, "SIGKILL", true);
        }
      }
      for (const target of targets) {
        killProcess(target.pid, "SIGKILL", false);
      }
      if (Date.now() >= deadline) {
        const pids = targets.map((target) => target.pid).join(", ");
        throw new Error(`timed-out host processes did not stop: ${pids}`);
      }
      await delay(RECOVER_POLL_MS);
    }
  }
}

/**
 * Launch a command through `execution` and coordinate its stop-promise, timeout, cancellation,
 * close-event, and single-settlement lifecycle, leaving output buffering and exit
 * interpretation to the caller.
 */
export function runCommand(
  execution: Execution,
  options: RunCommandOptions,
): Promise<CommandOutcome> {
  const { command, signal, timeoutMs, onStdout, onStderr } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const child = execution.launch(command);
    if (onStdout) {
      child.stdout.setEncoding("utf8").on("data", onStdout);
    } else {
      child.stdout.resume();
    }
    if (onStderr) {
      child.stderr.setEncoding("utf8").on("data", onStderr);
    } else {
      child.stderr.resume();
    }

    // Stop a command that times out or is cancelled, settling once any in-flight stop finishes
    // (or immediately if stop itself fails).
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    let stopPromise: Promise<void> | undefined;
    let timedOut = false;
    const finish = (settle: () => void) => {
      if (done) {
        return;
      }
      done = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", stop);
      settle();
    };
    const stop = () => {
      if (stopPromise) {
        return;
      }
      stopPromise = stopChild(execution, child);
      stopPromise.catch((error) => {
        finish(() => reject(error));
      });
    };
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);
    }
    signal?.addEventListener("abort", stop, { once: true });

    child.on("error", (error) => {
      finish(() => resolve({ kind: "error", error }));
    });
    child.on("close", (code) => {
      const settle = () => {
        finish(() => {
          if (signal?.aborted) {
            reject(signal.reason);
          } else {
            resolve({ kind: "exit", code, timedOut });
          }
        });
      };
      if (stopPromise) {
        void stopPromise.then(settle, (error) => finish(() => reject(error)));
      } else {
        settle();
      }
    });
  });
}

/** Stop a child through its execution (or `stopGroup`), returning its completion promise. */
function stopChild(execution: Execution, child: ChildProcess): Promise<void> {
  try {
    return Promise.resolve(execution.stop ? execution.stop(child) : stopGroup(child));
  } catch (error) {
    return Promise.reject(error);
  }
}

async function waitForExitOrGrace(exited: Promise<void> | undefined): Promise<void> {
  if (!exited) {
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  const grace = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, KILL_AFTER_MS);
    timer.unref();
  });
  try {
    await Promise.race([exited, grace]);
  } finally {
    clearTimeout(timer);
  }
}

function destroyStdio(child: ChildProcess, closed: WeakSet<ChildProcess>): void {
  if (closed.has(child)) {
    return;
  }
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function captureFailure(cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `failed to snapshot host descendants before stopping timed-out command: ${detail}`,
    { cause },
  );
}

function probeSystemd(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  try {
    execFileSync("systemd-run", [...SYSTEMD_SCOPE_ARGS, "--", "true"], {
      stdio: "ignore",
      timeout: 2000,
    });
    return true;
  } catch {
    return false;
  }
}

async function stopSystemdUnit(unit: string, timeoutMs = RECOVER_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await systemdUnitState(unit);
    if (state === "inactive" || state === "failed") {
      return;
    }
    await killSystemdUnit(unit);
    if (Date.now() >= deadline) {
      throw new Error(`timed-out host scope did not stop: ${unit}`);
    }
    await delay(RECOVER_POLL_MS);
  }
}

async function systemdUnitState(unit: string): Promise<string> {
  const { stdout } = await exec(
    "systemctl",
    ["--user", "show", "--property=ActiveState", "--value", unit],
    { timeout: 5000 },
  );
  return stdout.trim();
}

async function killSystemdUnit(unit: string): Promise<void> {
  try {
    await exec("systemctl", ["--user", "kill", "--kill-whom=all", "-s", "SIGKILL", unit], {
      timeout: 5000,
    });
  } catch (error) {
    const state = await systemdUnitState(unit).catch(() => "");
    if (state === "inactive" || state === "failed") {
      return;
    }
    throw error;
  }
}

/**
 * Start a command in its own process group, with its output piped, so stopping it stops
 * whatever it started too.
 */
export function spawnGroup(
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; input?: string },
): ChildProcessWithoutNullStreams {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
  });
  // A failed launch can close the pipe before the parent writes its input.
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") {
      child.emit("error", error);
    }
  });
  child.stdin.end(options.input);
  return child;
}

/**
 * Ask a group started by spawnGroup to stop, and kill it if it hasn't by the time its output
 * closes or the grace period ends. The child's "close" event comes once the group has let go
 * of its output.
 */
export function stopGroup(child: ChildProcess): void {
  signalGroup(child, "SIGTERM");
  const timer = setTimeout(() => signalGroup(child, "SIGKILL"), KILL_AFTER_MS);
  timer.unref();
  child.once("close", () => {
    clearTimeout(timer);
    signalGroup(child, "SIGKILL");
  });
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) {
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group is already gone
  }
}

function killProcess(pid: number, signal: NodeJS.Signals, allowEperm: boolean): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH" || (allowEperm && code === "EPERM")) {
      return;
    }
    throw error;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ancestorsOf(byPid: Map<number, ProcessInfo>, startPid: number): Set<number> {
  const set = new Set<number>([startPid]);
  let current = byPid.get(startPid);
  while (current && current.ppid > 0 && !set.has(current.ppid)) {
    set.add(current.ppid);
    current = byPid.get(current.ppid);
  }
  return set;
}

function childrenByParent(processes: ProcessInfo[]): Map<number, ProcessInfo[]> {
  const map = new Map<number, ProcessInfo[]>();
  for (const info of processes) {
    const list = map.get(info.ppid);
    if (list) {
      list.push(info);
    } else {
      map.set(info.ppid, [info]);
    }
  }
  return map;
}

function findTargets(
  processes: ProcessInfo[],
  tracked: Map<number, string>,
): { targets: ProcessInfo[]; protectedPgids: Set<number>; canSignalGroup: boolean } {
  const byPid = new Map(processes.map((info) => [info.pid, info]));
  const ancestors = ancestorsOf(byPid, process.pid);
  const canSignalGroup = byPid.has(process.pid);
  const protectedPgids = new Set<number>();
  for (const pid of ancestors) {
    const info = byPid.get(pid);
    if (info && info.pgid > 0) {
      protectedPgids.add(info.pgid);
    }
  }

  const children = childrenByParent(processes);
  const byPgid = new Map<number, ProcessInfo[]>();
  for (const info of processes) {
    if (!info.zombie && info.pgid > 1) {
      const group = byPgid.get(info.pgid);
      if (group) {
        group.push(info);
      } else {
        byPgid.set(info.pgid, [info]);
      }
    }
  }

  const targetPids = new Set<number>();
  const queue: ProcessInfo[] = [];
  const add = (info: ProcessInfo) => {
    if (info.zombie || ancestors.has(info.pid) || targetPids.has(info.pid)) {
      return;
    }
    targetPids.add(info.pid);
    queue.push(info);
  };

  for (const info of processes) {
    if (info.tagged || tracked.get(info.pid) === info.start) {
      add(info);
    }
  }

  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const child of children.get(current.pid) ?? []) {
      add(child);
    }
    if (canSignalGroup && current.pgid > 1 && !protectedPgids.has(current.pgid)) {
      for (const peer of byPgid.get(current.pgid) ?? []) {
        add(peer);
      }
    }
  }

  const targets = [...targetPids]
    .map((pid) => byPid.get(pid))
    .filter((info): info is ProcessInfo => info !== undefined);
  return { targets, protectedPgids, canSignalGroup };
}

export async function listProcesses(envKey: string): Promise<ProcessInfo[]> {
  const marker = `${envKey}=1`;
  if (process.platform === "linux") {
    return listLinuxProcesses(marker);
  }
  if (process.platform === "darwin") {
    const { stdout } = await exec(
      "ps",
      ["-Exww", "-o", "pid=,ppid=,pgid=,stat=,lstart=,command="],
      {
        env: { ...process.env, LC_ALL: "C" },
        maxBuffer: 64 * 1024 * 1024,
        timeout: 5000,
      },
    );
    return parsePsOutput(stdout, marker);
  }
  throw new Error(`host timeout recovery is not supported on ${process.platform}`);
}

async function listLinuxProcesses(marker: string): Promise<ProcessInfo[]> {
  const entries = (await readdir("/proc")).filter((entry) => /^\d+$/.test(entry));
  const processes: ProcessInfo[] = [];
  for (let i = 0; i < entries.length; i += PROC_BATCH_SIZE) {
    const batch = entries.slice(i, i + PROC_BATCH_SIZE);
    const items = await Promise.all(batch.map((entry) => readLinuxProcess(entry, marker)));
    for (const item of items) {
      if (item) {
        processes.push(item);
      }
    }
  }
  return processes;
}

async function readLinuxProcess(entry: string, marker: string): Promise<ProcessInfo | undefined> {
  const pid = Number(entry);
  let stat: string;
  try {
    stat = await readFile(`/proc/${entry}/stat`, "utf8");
  } catch (error) {
    if (isGoneOrDenied(error)) {
      return undefined;
    }
    throw error;
  }
  const parsed = parseProcStat(pid, stat);
  if (!parsed) {
    return undefined;
  }
  let tagged = false;
  if (!parsed.zombie && pid !== process.pid) {
    try {
      const environ = await readFile(`/proc/${entry}/environ`, "utf8");
      tagged = environ.split("\0").includes(marker);
    } catch (error) {
      if (!isGoneOrDenied(error)) {
        throw error;
      }
    }
  }
  return { ...parsed, tagged };
}

function isGoneOrDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH" || code === "EACCES" || code === "EPERM";
}

/** Parse `/proc/<pid>/stat` into process metadata, handling spaces or `)` in the command name. */
export function parseProcStat(pid: number, stat: string): Omit<ProcessInfo, "tagged"> | undefined {
  const end = stat.lastIndexOf(")");
  if (end === -1) {
    return undefined;
  }
  const fields = stat
    .slice(end + 2)
    .trim()
    .split(" ");
  if (fields.length < 20) {
    return undefined;
  }
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const start = fields[19];
  if (!Number.isInteger(ppid) || !Number.isInteger(pgid) || !start) {
    return undefined;
  }
  return {
    pid,
    ppid,
    pgid,
    start,
    zombie: fields[0] === "Z",
  };
}

/** Parse macOS `ps -Exww -o pid=,ppid=,pgid=,stat=,lstart=,command=` output. */
export function parsePsOutput(output: string, marker: string): ProcessInfo[] {
  const processes: ProcessInfo[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s*(.*)$/.exec(
      line,
    );
    if (!match) {
      continue;
    }
    const zombie = match[4].startsWith("Z");
    processes.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      start: match[5],
      zombie,
      tagged: !zombie && match[6].split(/\s+/).includes(marker),
    });
  }
  return processes;
}
