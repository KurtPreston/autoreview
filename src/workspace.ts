/** A standalone checkout for a dev container, without the host's Git credentials. */
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Checkout, resolveCommit, seedCheckout } from "./git.ts";
import { DevContainer } from "./devcontainer.ts";

class ProjectCheckout extends Checkout {
  readonly #source: Checkout;

  constructor(container: DevContainer, source: Checkout, dispose: () => Promise<void>) {
    super(container.dir, container, { dispose });
    this.#source = source;
  }

  override async push(
    branch: string,
    { commit = "HEAD", expected }: { commit?: string; expected?: string } = {},
  ): Promise<boolean> {
    // Transfer objects, not credentials. Only the original checkout knows how to push.
    const sha = await resolveCommit(this.dir, commit);
    await this.#source.git("fetch", "--quiet", "--no-write-fetch-head", this.dir, sha);
    return this.#source.push(branch, { commit: sha, expected });
  }
}

export async function projectWorkspace(source: Checkout, sha: string, baseSha?: string) {
  // Docker VMs on macOS commonly share the home directory but not the system temp tree.
  const parent = process.platform === "darwin" ? homedir() : tmpdir();
  const root = await mkdtemp(join(parent, ".autoreview-project-"));
  const dir = join(root, "repo");
  const container = new DevContainer(dir);
  let cleaning: Promise<void> | undefined;
  const clearWorkspace = async () => {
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
  const cleanup = () => {
    const task = (cleaning ??= clearWorkspace().finally(() => {
      if (cleaning === task) {
        cleaning = undefined;
      }
    }));
    return task;
  };
  const checkout = new ProjectCheckout(container, source, async () => {
    await container.close();
    await cleanup();
  });
  try {
    // Fetch the head, base and their history without a remote, shared objects or linked worktree.
    await seedCheckout(source, checkout, { head: sha, extra: [baseSha] });
    return { checkout, container, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
