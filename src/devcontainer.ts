/** One disposable project environment, owned by one deliberation. */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Checkout } from "./git.ts";
import { spawnGroup, stopGroup } from "./processes.ts";

const exec = promisify(execFile);
const SETUP_MS = 15 * 60_000;

/** Do not pass the workflow's environment to the CLI or project setup commands. */
export function containerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "HOME",
    "USER",
    "TMPDIR",
    "DOCKER_CONFIG",
    "DOCKER_CONTEXT",
    "DOCKER_HOST",
  ]) {
    if (process.env[key]) {
      env[key] = process.env[key];
    }
  }
  return env;
}

function definition(dir: string): string {
  const files = [".devcontainer/devcontainer.json", ".devcontainer.json"].filter((name) =>
    existsSync(join(dir, name)),
  );
  if (files.length !== 1) {
    throw new Error(
      "expected exactly one of .devcontainer/devcontainer.json or .devcontainer.json",
    );
  }
  return join(dir, files[0]);
}

/** Run setup in its own process group so cancellation also stops builds and lifecycle commands. */
async function run(dir: string, args: string[], signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const child = spawnGroup("devcontainer", args, { cwd: dir, env: containerEnv() });
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", (data) => (output += data));
  child.stderr.setEncoding("utf8").on("data", (data) => (errors = (errors + data).slice(-4000)));
  const stop = () => stopGroup(child);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    signal.throwIfAborted();
    if (code !== 0) {
      throw new Error(`devcontainer ${args[0]} failed: ${errors}\n${output.slice(-2000)}`);
    }
    return output.trim();
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export class DevContainer {
  readonly label = `autoreview.run=${randomUUID()}`;
  readonly tasks: { host: string; guest: string };
  readonly dir: string;
  #id?: string;
  #started = false;
  #workspace?: string;

  constructor(dir: string) {
    this.dir = dir;
    this.tasks = { host: join(dirname(dir), "tasks"), guest: "/tmp/autoreview" };
  }

  async start(checkout: Checkout, options: { signal?: AbortSignal; log: (text: string) => void }) {
    const timeout = AbortSignal.timeout(SETUP_MS);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const started = Date.now();
    const heartbeat = setInterval(() => {
      options.log(
        `dev container setup still running (${Math.round((Date.now() - started) / 1000)}s)`,
      );
    }, 30_000);
    try {
      options.log("checking dev container definition");
      const sha = await checkout.head();
      const workspace = await this.#up(signal);
      // A bind mount can have a different owner than the image's default user.
      await run(
        this.dir,
        this.execArgs(["git", "config", "--global", "--add", "safe.directory", workspace]),
        signal,
      );
      const head = await run(this.dir, this.execArgs(["git", "rev-parse", "HEAD"]), signal);
      if (head !== sha || (await checkout.head()) !== sha || (await checkout.dirty())) {
        throw new Error("setup must leave a clean checkout at the pull request head");
      }
      await run(
        this.dir,
        this.execArgs(["sh", "-c", 'test -w . && test -w "$1"', "sh", this.tasks.guest]),
        signal,
      );
      options.log("dev container ready");
    } catch (error) {
      const reason = timeout.aborted ? "timed out after 15 minutes" : (error as Error).message;
      throw new Error(`dev container setup failed: ${reason}`, { cause: error });
    } finally {
      clearInterval(heartbeat);
    }
  }

  async #up(signal: AbortSignal) {
    const config = definition(this.dir);
    const common = ["--workspace-folder", this.dir, "--config", config, "--id-label", this.label];
    const raw = await run(this.dir, ["read-configuration", ...common], signal);
    const { configuration } = JSON.parse(raw);
    if (
      configuration?.dockerComposeFile ||
      !(configuration?.image || configuration?.build?.dockerfile || configuration?.dockerFile)
    ) {
      throw new Error("expected a single image or Dockerfile; Compose is not supported");
    }

    // The CLI may create a container before a lifecycle command fails and returns no ID.
    await mkdir(this.tasks.host);
    this.#started = true;
    const lock = existsSync(join(dirname(config), ".devcontainer-lock.json"));
    const result = await run(
      this.dir,
      [
        "up",
        ...common,
        lock ? "--frozen-lockfile" : "--no-lockfile",
        "--mount",
        `type=bind,source=${this.tasks.host},target=${this.tasks.guest}`,
      ],
      signal,
    );
    const { containerId, remoteWorkspaceFolder } = JSON.parse(result);
    if (!containerId || !remoteWorkspaceFolder) {
      throw new Error("devcontainer up returned no container ID or workspace");
    }
    this.#id = containerId;
    this.#workspace = remoteWorkspaceFolder;
    return remoteWorkspaceFolder;
  }

  execArgs(args: string[]): string[] {
    if (!this.#id || !this.#workspace) {
      throw new Error("dev container is not running");
    }
    return ["exec", "--container-id", this.#id, "--workspace-folder", this.dir, ...args];
  }

  async close(): Promise<void> {
    if (!this.#started) {
      return;
    }
    const options = { env: containerEnv(), timeout: 2000 };
    const { stdout } = await exec(
      "docker",
      ["ps", "-aq", "--no-trunc", "--filter", `label=${this.label}`],
      options,
    );
    const ids = stdout.trim().split(/\s+/).filter(Boolean);
    if (ids.length) {
      await exec("docker", ["rm", "-fv", ...ids], options);
    }
    this.#started = false;
    this.#id = undefined;
  }
}
