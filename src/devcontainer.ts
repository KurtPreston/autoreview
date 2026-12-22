/** One disposable project environment, owned by one deliberation. */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Checkout } from "./git.ts";
import { spawnGroup, stopGroup, type Execution } from "./processes.ts";
import { copilotToken, stageCopilot } from "./container-copilot.ts";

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

function lockfile(config: string): string {
  return join(
    dirname(config),
    basename(config).startsWith(".") ? ".devcontainer-lock.json" : "devcontainer-lock.json",
  );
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

export class DevContainer implements Execution {
  readonly label = `autoreview.run=${randomUUID()}`;
  readonly tasks: { host: string; guest: string };
  readonly dir: string;
  #id?: string;
  #image?: string;
  #started = false;
  #upTask?: Promise<void>;
  #setupStop?: AbortController;
  #detachAbort?: () => void;
  #config?: string;
  #configSnapshot?: string;
  #workspace?: string;
  #copilot?: string;
  #token?: string;
  #closing?: Promise<void>;

  constructor(dir: string) {
    this.dir = dir;
    this.tasks = { host: join(dirname(dir), "tasks"), guest: "/tmp/autoreview" };
  }

  async start(
    checkout: Checkout,
    options: {
      signal?: AbortSignal;
      log: (text: string) => void;
      usesToken: (value: string) => boolean;
    },
  ) {
    const timeout = AbortSignal.timeout(SETUP_MS);
    const setupStop = new AbortController();
    this.#setupStop = setupStop;
    const signal = options.signal
      ? AbortSignal.any([timeout, setupStop.signal, options.signal])
      : AbortSignal.any([timeout, setupStop.signal]);
    const started = Date.now();
    const heartbeat = setInterval(() => {
      options.log(
        `dev container setup still running (${Math.round((Date.now() - started) / 1000)}s)`,
      );
    }, 30_000);
    try {
      options.log("checking dev container definition");
      const config = definition(this.dir);
      this.#token = copilotToken(options.usesToken);
      const sha = await checkout.head();
      await this.#up(config, signal, options);
      this.#workspace = await this.#verifyWorkspace(checkout, sha, signal);
      await run(
        this.dir,
        this.execArgs(["sh", "-c", 'test -w "$1"', "sh", this.tasks.guest]),
        signal,
      );
      const platform = await run(
        this.dir,
        this.execArgs([
          "sh",
          "-c",
          "uname -m; if ls /lib/ld-musl-*.so.1 >/dev/null 2>&1; then echo musl; else echo glibc; fi",
        ]),
        signal,
      );
      this.#copilot = await stageCopilot({
        tasks: this.tasks,
        platform,
        signal,
        env: containerEnv(),
      });
      // Keep session files inside the container, not in a root-owned tree on the host.
      await run(
        this.dir,
        this.execArgs(["cp", "-R", `${this.tasks.guest}/home`, "/tmp/autoreview-home"]),
        signal,
      );
      await run(this.dir, this.execArgs([this.#copilot, "--version"]), signal);
      signal.throwIfAborted();
      options.log("dev container ready");
    } catch (error) {
      await this.close().catch((cleanupError) =>
        options.log(`dev container cleanup failed: ${(cleanupError as Error).message}`),
      );
      options.signal?.throwIfAborted();
      const reason = timeout.aborted ? "timed out after 15 minutes" : (error as Error).message;
      throw new Error(`dev container setup failed: ${reason}`, { cause: error });
    } finally {
      clearInterval(heartbeat);
      if (this.#setupStop === setupStop) {
        this.#setupStop = undefined;
      }
    }
  }

  async #up(
    config: string,
    signal: AbortSignal,
    options: { signal?: AbortSignal; log: (text: string) => void },
  ) {
    await exec("docker", ["info", "--format", "{{.ServerVersion}}"], {
      signal,
      env: containerEnv(),
    });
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
    signal.throwIfAborted();
    await mkdir(this.tasks.host);
    // Snapshot the startup config outside the checkout so exec keeps the PR head's environment.
    const snapshot = join(dirname(this.dir), "devcontainer.json");
    await copyFile(config, snapshot);
    this.#config = config;
    this.#configSnapshot = snapshot;
    signal.throwIfAborted();
    this.#started = true;
    const lock = existsSync(lockfile(config));
    const up = run(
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
    const upTask = up.then(
      () => {},
      () => {},
    );
    this.#upTask = upTask;
    upTask.finally(() => {
      if (this.#upTask === upTask) {
        this.#upTask = undefined;
      }
    });
    // Start cleanup on cancellation without waiting for status reporting or the outer finally.
    const onAbort = () => {
      this.close().catch((error) =>
        options.log(`dev container cleanup failed: ${(error as Error).message}`),
      );
    };
    this.#detachAbort = () => options.signal?.removeEventListener("abort", onAbort);
    if (options.signal?.aborted) {
      onAbort();
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }
    const result = await up;
    const { containerId, remoteWorkspaceFolder } = JSON.parse(result);
    if (!containerId || !remoteWorkspaceFolder) {
      throw new Error("devcontainer up returned no container ID or workspace");
    }
    this.#id = containerId;
    this.#workspace = remoteWorkspaceFolder;
    return remoteWorkspaceFolder;
  }

  /** Resolve the mounted Git root inside the container and prove it shares edits with the host. */
  async #verifyWorkspace(checkout: Checkout, sha: string, signal: AbortSignal): Promise<string> {
    if ((await checkout.head()) !== sha || (await checkout.dirty())) {
      throw new Error("setup must leave a clean checkout at the pull request head");
    }
    let root: string;
    try {
      root = await run(
        this.dir,
        this.execArgs(["git", "-c", "safe.directory=*", "rev-parse", "--show-toplevel"]),
        signal,
      );
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      throw new Error(
        `workspace must be inside the mounted Git repository: ${(error as Error).message}`,
        { cause: error },
      );
    }
    if (!root || !posix.isAbsolute(root)) {
      throw new Error("workspace must be inside the mounted Git repository");
    }
    // A bind mount can have a different owner than the image's default user.
    await run(
      this.dir,
      this.execArgs(["git", "config", "--global", "--add", "safe.directory", root]),
      signal,
    );
    const head = await run(
      this.dir,
      this.execArgs(["git", "-C", root, "rev-parse", "HEAD"]),
      signal,
    );
    if (head !== sha) {
      throw new Error("setup must leave a clean checkout at the pull request head");
    }
    // Prove the resolved Git root is a writable two-way bind mount of the host checkout.
    const hostProbe = `.autoreview-host-${randomUUID()}`;
    const guestProbe = `.autoreview-guest-${randomUUID()}`;
    const hostNonce = randomUUID();
    const guestNonce = randomUUID();
    await writeFile(join(this.dir, hostProbe), hostNonce);
    try {
      try {
        await run(
          this.dir,
          this.execArgs([
            "sh",
            "-c",
            'test -d "$1" && test -w "$1" && [ "$(cat "$1/$2")" = "$3" ] && (umask 022 && printf "%s" "$4" > "$1/$5")',
            "sh",
            root,
            hostProbe,
            hostNonce,
            guestNonce,
            guestProbe,
          ]),
          signal,
        );
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }
        throw new Error("workspace must share a writable bind mount with the repository root", {
          cause: error,
        });
      }
      let echoed = "";
      try {
        echoed = await readFile(join(this.dir, guestProbe), "utf8");
      } catch {
        // Missing or unreadable probe means container writes did not land in the host checkout.
      }
      if (echoed !== guestNonce) {
        throw new Error("workspace must share a writable bind mount with the repository root");
      }
    } finally {
      await rm(join(this.dir, hostProbe), { force: true });
      await rm(join(this.dir, guestProbe), { force: true });
    }
    return root;
  }

  execArgs(args: string[]): string[] {
    if (!this.#id || !this.#workspace || !this.#config || !this.#configSnapshot) {
      throw new Error("dev container is not running");
    }
    return [
      "exec",
      "--container-id",
      this.#id,
      "--workspace-folder",
      this.dir,
      "--config",
      this.#config,
      "--override-config",
      this.#configSnapshot,
      ...args,
    ];
  }

  launch(command: Parameters<Execution["launch"]>[0]) {
    if (!this.#workspace || !this.#copilot || !this.#token) {
      throw new Error("dev container is not ready");
    }
    const rel = relative(this.dir, command.cwd);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`command working directory is outside the checkout: ${command.cwd}`);
    }
    const cwd = posix.join(this.#workspace, ...rel.split(sep).filter(Boolean));
    const agent = command.kind === "agent";
    // Send the credential over stdin, never in an argument or in the container's environment.
    const args = agent
      ? [
          "sh",
          "-c",
          'cd "$1" || exit 1; IFS= read -r COPILOT_GITHUB_TOKEN || exit 1; export COPILOT_GITHUB_TOKEN; export COPILOT_HOME="$2"; shift 2; exec "$@"',
          "sh",
          cwd,
          "/tmp/autoreview-home",
          this.#copilot,
          ...command.args,
        ]
      : [
          "sh",
          "-c",
          'cd "$1" || exit 1; shift; "$@"; printf "\\nautoreview-exit:%s\\n" "$?" >&2',
          "sh",
          cwd,
          command.bin,
          ...command.args,
        ];
    return spawnGroup("devcontainer", this.execArgs(args), {
      cwd: this.dir,
      env: containerEnv(),
      input: agent ? `${this.#token}\n` : undefined,
    });
  }

  async recoverAfterTimeout(): Promise<void> {
    // Killing `devcontainer exec` doesn't stop its guest processes. Restart only this
    // run's disposable container before cleaning the checkout or starting another turn.
    if (!this.#id || this.#closing) {
      throw new Error("dev container is not running");
    }
    await exec("docker", ["restart", "--time", "0", this.#id], {
      env: containerEnv(),
      timeout: 60_000,
    });
  }

  checkResult(code: number | null, stderr: string) {
    const status = /\nautoreview-exit:(\d+)\s*$/.exec(stderr);
    if (code !== 0 || !status) {
      throw new Error(`dev container check could not run: ${stderr.trim()}`);
    }
    return { code: Number(status[1]), stderr: stderr.slice(0, status.index) };
  }

  close(): Promise<void> {
    return (this.#closing ??= this.#remove());
  }

  /** Empty the scratch root as container root when the host cannot remove root-owned directories. */
  async clear(dir: string): Promise<boolean> {
    if (resolve(dir) !== resolve(dirname(this.dir))) {
      throw new Error("can only clear the container's scratch directory");
    }
    if (this.#closing) {
      await this.#closing.catch(() => {});
    }
    const image = this.#image ?? (await this.#findImage());
    if (!image) {
      return false;
    }
    const source = await realpath(dir);
    await exec(
      "docker",
      [
        "run",
        "--rm",
        "--user",
        "0",
        "--network",
        "none",
        "--entrypoint",
        "sh",
        "--mount",
        `type=bind,source=${source},target=/cleanup`,
        image,
        "-c",
        "rm -rf -- /cleanup/* /cleanup/.[!.]* /cleanup/..?*",
      ],
      { env: containerEnv(), timeout: 60_000 },
    );
    return true;
  }

  async #containerImage(id: string, options: { env: NodeJS.ProcessEnv; timeout: number }) {
    try {
      const { stdout } = await exec("docker", ["inspect", "--format", "{{.Image}}", id], options);
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  async #findImage(): Promise<string | undefined> {
    if (!this.#started) {
      return undefined;
    }
    const options = { env: containerEnv(), timeout: 2000 };
    try {
      const id =
        this.#id ??
        (
          await exec(
            "docker",
            ["ps", "-aq", "--no-trunc", "--filter", `label=${this.label}`],
            options,
          )
        ).stdout
          .trim()
          .split(/\s+/)
          .find(Boolean);
      return id ? await this.#containerImage(id, options) : undefined;
    } catch {
      return undefined;
    }
  }

  async #removeContainers(): Promise<void> {
    const options = { env: containerEnv(), timeout: 2000 };
    const { stdout } = await exec(
      "docker",
      ["ps", "-aq", "--no-trunc", "--filter", `label=${this.label}`],
      options,
    );
    const ids = stdout.trim().split(/\s+/).filter(Boolean);
    if (ids.length) {
      this.#image ??= await this.#containerImage(ids[0], options);
      await exec("docker", ["rm", "-fv", ...ids], { ...options, timeout: 60_000 });
    }
  }

  async #remove(): Promise<void> {
    this.#detachAbort?.();
    this.#detachAbort = undefined;
    const snapshot = this.#configSnapshot;
    try {
      if (!this.#started) {
        return;
      }
      this.#setupStop?.abort(new Error("dev container closed"));
      const upTask = this.#upTask;
      let firstError: unknown;
      try {
        await this.#removeContainers();
      } catch (error) {
        firstError = error;
      }
      if (upTask) {
        // Wait for an in-flight `devcontainer up` to exit, then sweep again for late-created containers.
        await upTask;
        await this.#removeContainers();
      } else if (firstError) {
        throw firstError;
      }
      this.#started = false;
      this.#id = undefined;
    } finally {
      if (snapshot) {
        this.#configSnapshot = undefined;
        this.#config = undefined;
        await rm(snapshot, { force: true }).catch(() => {});
      }
    }
  }
}
