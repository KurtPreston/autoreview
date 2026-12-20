import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, posix } from "node:path";
import type { RoleConfig } from "./config.ts";
import { HostExecution, stopChild, type Execution } from "./processes.ts";
import { extractJson, SchemaError, type Validator } from "./schemas.ts";

/** Which tools an agent may use, in the Copilot CLI's permission syntax. */
export interface Permissions {
  /** Allow every tool except those denied. */
  allowAll: boolean;
  allow: string[];
  deny: string[];
}

/** One agent call: who, where, what to do, and what it must answer. */
export interface AgentCall<T> {
  /** For logs and errors. */
  name: string;
  role: RoleConfig;
  /** The checkout the agent works in. */
  cwd: string;
  /** Base environment before stripping forge tokens. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  execution?: Execution;
  /** Full instructions, written to a file the agent reads. */
  task: string;
  validate: Validator<T>;
  permissions: Permissions;
  timeoutMs: number;
  /** Copilot CLI session UUID to create or resume; a fresh UUID is created when omitted. */
  sessionId?: string;
  /** Progress lines, such as for the Actions log. */
  log?: (message: string) => void;
  /** Stops the CLI when aborted, as when the job is cancelled. */
  signal?: AbortSignal;
}

/** How often a running call says it's still working. */
const HEARTBEAT_MS = 30_000;

/** Calls made per model, for the summary. */
export type Usage = Record<string, number>;

export class AgentError extends Error {}
export class AgentTimeoutError extends AgentError {}

/** Commands that only read, which the reviewer may run. */
const READ_ONLY = [
  "git diff",
  "git log",
  "git show",
  "git blame",
  "git grep",
  "rg",
  "grep",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
];

/** Git commands the fixer must leave to the loop, which commits and pushes. */
const LOOP_GIT = [
  "git push",
  "git commit",
  "git reset",
  "git checkout",
  "git switch",
  "git rebase",
  "git merge",
  "git stash",
  "git tag",
  "git branch",
  "git remote",
  "git config",
];

/** The reviewer reads and runs read-only commands, and writes nothing. */
export function reviewerPermissions(): Permissions {
  return { allowAll: false, allow: READ_ONLY.map(shell), deny: ["write"] };
}

/**
 * The fixer edits and runs anything but loop-owned git commands and the commands the loop
 * denies it, such as heavy checks on a runner that can't afford them.
 */
export function fixerPermissions(denied: string[] = []): Permissions {
  return { allowAll: true, allow: [], deny: [...LOOP_GIT, ...denied].map(shell) };
}

function shell(command: string): string {
  return `shell(${command})`;
}

/** The Copilot CLI's arguments for a call whose task sits in `taskFile`. */
export function copilotArgs(call: AgentCall<unknown>, taskFile: string, runDir: string): string[] {
  const prompt =
    `Your task is in ${taskFile}. Read the whole file first and follow it. ` +
    `Finish by answering with only the JSON object it asks for, and nothing else.`;

  // Non-interactive, final answer only, without built-in GitHub servers
  const args = ["-p", prompt, "-s", "--no-ask-user", "--disable-builtin-mcps", "--no-color"];
  args.push(
    "--model",
    call.role.model,
    "--reasoning-effort",
    call.role.effort,
    "--add-dir",
    runDir,
  );
  if (call.sessionId) {
    args.push("--session-id", call.sessionId);
  }

  // Tool permissions: denials win over allowances
  if (call.permissions.allowAll) {
    args.push("--allow-all-tools");
  }
  for (const tool of call.permissions.allow) {
    args.push("--allow-tool", tool);
  }
  for (const tool of call.permissions.deny) {
    args.push("--deny-tool", tool);
  }
  return args;
}

/**
 * Run an agent and return its validated answer. An invalid answer gets one
 * retry, told what was wrong; a failed or timed-out run throws.
 */
export async function runAgent<T>(call: AgentCall<T>, usage: Usage): Promise<T> {
  const bin = process.env.AUTOREVIEW_COPILOT ?? "copilot";
  // Keep failure diagnostics on the host after the disposable workspace is gone.
  const runDir = await mkdtemp(join(tmpdir(), `autoreview-${call.name}-`));
  const tasks = call.execution?.tasks;
  const shared = tasks && (await mkdtemp(join(tasks.host, "call-")));
  const agentDir = tasks && shared ? posix.join(tasks.guest, basename(shared)) : runDir;
  const sessionId = call.sessionId ?? randomUUID();

  // First attempt, then one retry in the same session quoting the problem
  let task = call.task;
  for (let attempt = 1; ; attempt++) {
    call.signal?.throwIfAborted();
    const file = `task-${attempt}.md`;
    await writeFile(join(runDir, file), task);
    if (shared) {
      await copyFile(join(runDir, file), join(shared, file));
    }
    const args = copilotArgs({ ...call, sessionId }, posix.join(agentDir, file), agentDir);
    usage[call.role.model] = (usage[call.role.model] ?? 0) + 1;
    const output = await logged(call, attempt, () => run(bin, args, call));
    await writeFile(join(runDir, `answer-${attempt}.txt`), output);
    try {
      const value = call.validate(extractJson(output));
      await rm(runDir, { recursive: true, force: true });
      if (shared) {
        await rm(shared, { recursive: true, force: true });
      }
      return value;
    } catch (error) {
      if (!(error instanceof SchemaError) || attempt === 2) {
        throw new AgentError(
          `${call.name}: invalid answer (${(error as Error).message}); see ${runDir}`,
        );
      }
      call.log?.(`${call.name}: invalid answer (${error.message}); retrying`);
      task = retryTask(output, error.message);
    }
  }
}

/** Run one CLI call, logging when it starts, while it works, and how it ended. */
async function logged(
  call: AgentCall<unknown>,
  attempt: number,
  work: () => Promise<string>,
): Promise<string> {
  // Say who started, then keep saying it's still going
  const who = `${call.name} (${call.role.model}, ${call.role.effort})`;
  const started = Date.now();
  const retry = attempt > 1 ? ", retry" : "";
  call.log?.(`${who} started${retry}`);
  const heartbeat = setInterval(
    () => call.log?.(`${who} still working, ${elapsed(started)}`),
    HEARTBEAT_MS,
  );
  heartbeat.unref();

  // Report how the call ended
  try {
    const output = await work();
    call.log?.(`${who} answered in ${elapsed(started)}`);
    return output;
  } catch (error) {
    call.log?.(`${who} failed after ${elapsed(started)}`);
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}

/** Time since a start, as `1m 05s` or `42s`. */
export function elapsed(since: number, now = Date.now()): string {
  const seconds = Math.round((now - since) / 1000);
  const minutes = Math.floor(seconds / 60);
  const rest = String(seconds % 60).padStart(minutes > 0 ? 2 : 1, "0");
  return minutes > 0 ? `${minutes}m ${rest}s` : `${rest}s`;
}

/** The rejection note for a retry in the same session. */
function retryTask(answer: string, problem: string): string {
  return [
    "## Your previous answer was rejected",
    `Problem: ${problem}`,
    "Any file changes you made are still in place; don't redo them. Answer again with only the JSON object.",
    "Previous answer:",
    "```",
    answer.slice(-4000),
    "```",
  ].join("\n\n");
}

/** Run the CLI, returning its output, or throwing on failure, timeout or cancellation. */
function run(bin: string, args: string[], call: AgentCall<unknown>): Promise<string> {
  return new Promise((resolve, reject) => {
    const { signal } = call;
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const execution = call.execution ?? new HostExecution();
    const child = execution.launch({
      kind: "agent",
      bin,
      args,
      cwd: call.cwd,
      env: agentEnv(call.env),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));

    // Stop a run that takes too long or is cancelled, with the commands it started, forcefully
    // if they ignore the request
    let done = false;
    const finish = (settle: () => void) => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      settle();
    };
    let stopPromise: Promise<void> | undefined;
    let timedOut = false;
    const stop = () => {
      if (stopPromise) {
        return;
      }
      stopPromise = stopChild(execution, child);
      stopPromise.catch((error) => {
        finish(() => reject(error));
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, call.timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });

    // Settle on exit, after any in-flight stop finishes (or immediately if stop fails)
    child.on("error", (error) => {
      finish(() => reject(new AgentError(`${call.name}: can't run ${bin}: ${error.message}`)));
    });
    child.on("close", (code) => {
      const settle = () => {
        finish(() => {
          if (signal?.aborted) {
            reject(signal.reason);
          } else if (timedOut) {
            reject(
              new AgentTimeoutError(
                `${call.name}: timed out after ${Math.round(call.timeoutMs / 1000)}s`,
              ),
            );
          } else if (code !== 0) {
            reject(
              new AgentError(
                `${call.name}: ${bin} exited ${code}: ${(stderr || stdout).trim().slice(-2000)}`,
              ),
            );
          } else {
            resolve(stdout);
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

/** Tokens the loop posts and pushes with, which agents must not hold. */
export const FORGE_TOKENS = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITEA_TOKEN",
  "AUTOREVIEW_REVIEWER_TOKEN",
  "AUTOREVIEW_FIXER_TOKEN",
];

/**
 * The environment an agent runs in: without the forge tokens, so the Copilot CLI signs in
 * with COPILOT_GITHUB_TOKEN rather than the workflow's token, and only the loop can act.
 * Without COPILOT_GITHUB_TOKEN, a GitHub token the CLI would have used is handed over as it.
 */
export function agentEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean = { ...env };
  clean.COPILOT_GITHUB_TOKEN ||= env.GH_TOKEN || env.GITHUB_TOKEN || undefined;
  if (!clean.COPILOT_GITHUB_TOKEN) {
    delete clean.COPILOT_GITHUB_TOKEN;
  }
  for (const name of FORGE_TOKENS) {
    delete clean[name];
  }
  return clean;
}
