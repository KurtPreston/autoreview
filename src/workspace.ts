/** A standalone checkout for a dev container, without the host's Git credentials. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Checkout } from "./git.ts";
import { DevContainer } from "./devcontainer.ts";

class ProjectCheckout extends Checkout {
  readonly #source: Checkout;

  constructor(container: DevContainer, source: Checkout) {
    super(container.dir, container);
    this.#source = source;
  }

  override async push(branch: string): Promise<boolean> {
    // Transfer objects, not credentials. Only the original checkout knows how to push.
    const sha = await this.head();
    await this.#source.git("fetch", "--quiet", "--no-write-fetch-head", this.dir, sha);
    return this.#source.push(branch, sha);
  }
}

export async function projectWorkspace(source: Checkout, sha: string, baseSha?: string) {
  // Docker VMs on macOS commonly share the home directory but not the system temp tree.
  const parent = process.platform === "darwin" ? homedir() : tmpdir();
  const root = await mkdtemp(join(parent, ".autoreview-project-"));
  const dir = join(root, "repo");
  const container = new DevContainer(dir);
  const cleanup = async () => {
    try {
      await rm(root, { recursive: true, force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "EACCES" && code !== "EPERM") || !(await container.clear(root))) {
        throw error;
      }
      await rm(root, { recursive: true, force: true });
    }
  };
  const checkout = new ProjectCheckout(container, source);
  try {
    // Fetch the head, base and their history without a remote, shared objects or linked worktree.
    await mkdir(checkout.dir);
    await checkout.git("init", "--quiet");
    const commits = baseSha && baseSha !== sha ? [sha, baseSha] : [sha];
    await checkout.git(
      "fetch",
      "--quiet",
      "--no-write-fetch-head",
      resolve(source.dir),
      ...commits,
    );
    await checkout.git("checkout", "--quiet", "--detach", sha);
    for (const key of ["user.name", "user.email"]) {
      const value = (await source.git("config", "--default", "", "--get", key)).trim();
      if (value) {
        await checkout.git("config", key, value);
      }
    }
    return { checkout, container, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
