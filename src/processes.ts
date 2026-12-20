/** Child processes stopped together with everything they start. */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";

/** Only agent and check commands use the project environment. Git stays on the host. */
export interface Execution {
  /** Shared scratch space when the agent sees different paths than the host. */
  tasks?: { host: string; guest: string };
  /** Stop any remote work left behind when the local agent process group was killed. */
  recoverAfterTimeout?(): Promise<void>;
  /** Distinguish a failed project check from a failed execution transport. */
  checkResult?(code: number | null, stderr: string): { code: number; stderr: string };
  launch(command: {
    kind: "agent" | "check";
    bin: string;
    args: string[];
    cwd: string;
    env?: NodeJS.ProcessEnv;
  }): ReturnType<typeof spawnGroup>;
}

export const host: Execution = {
  launch: ({ bin, args, cwd, env }) => spawnGroup(bin, args, { cwd, env }),
};

/** How long a process group has to stop after SIGTERM before it's killed. */
export const KILL_AFTER_MS = 2000;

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
