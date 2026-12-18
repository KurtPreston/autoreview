/** Stage the Linux CLI and instructions without mounting a host installation or login. */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { promisify } from "node:util";
import { FORGE_TOKENS } from "./agent.ts";

const exec = promisify(execFile);

export function copilotToken(usesToken: (value: string) => boolean): string {
  const token = process.env.COPILOT_GITHUB_TOKEN?.trim();
  if (
    !token ||
    /\s/.test(token) ||
    usesToken(token) ||
    FORGE_TOKENS.some((key) => process.env[key] === token)
  ) {
    throw new Error("dev container mode requires a separate Copilot-only COPILOT_GITHUB_TOKEN");
  }
  return token;
}

/** Copy only standing instructions, never login state or the operator's session history. */
export async function stageCopilot(options: {
  tasks: { host: string; guest: string };
  platform: string;
  signal: AbortSignal;
  env: NodeJS.ProcessEnv;
}): Promise<string> {
  const { tasks, platform, signal, env } = options;
  const source = process.env.COPILOT_HOME || join(homedir(), ".copilot");
  const home = join(tasks.host, "home");
  await mkdir(home);
  for (const file of ["copilot-instructions.md", "instructions"]) {
    if (existsSync(join(source, file))) {
      await cp(join(source, file), join(home, file), { recursive: true });
    }
  }

  // An explicit override names an executable inside the container, including test doubles.
  if (process.env.AUTOREVIEW_COPILOT) {
    return process.env.AUTOREVIEW_COPILOT;
  }
  const [machine, libc] = platform.split("\n");
  const arch = machine === "x86_64" ? "x64" : machine === "aarch64" ? "arm64" : undefined;
  if (!arch || !["glibc", "musl"].includes(libc)) {
    throw new Error(`unsupported Linux platform: ${platform}`);
  }

  // Resolve the native package on the host. The project image need not contain Node or npm.
  const pkg = `@github/copilot-linux${libc === "musl" ? "musl" : ""}-${arch}`;
  const version = process.env.AUTOREVIEW_COPILOT_VERSION || "latest";
  const command = { cwd: tasks.host, signal, env };
  const { stdout } = await exec(
    "npm",
    ["pack", "--loglevel=error", "--ignore-scripts", `${pkg}@${version}`],
    command,
  );
  const archive = stdout.trim();
  await exec("tar", ["-xzf", archive, "package/copilot"], command);
  await unlink(join(tasks.host, archive));
  return posix.join(tasks.guest, "package", "copilot");
}
