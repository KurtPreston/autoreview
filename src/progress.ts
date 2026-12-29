/** Shows where a run stands as a commit status on the pull request's latest commit. */
import type { CommitStatus, Forge } from "./forge.ts";

/**
 * Follows the commit the pull request is at, moving to each one the run pushes. Setting a
 * status is best effort: a token without the permission is logged, not fatal.
 */
export class Progress {
  readonly #forge: Forge;
  readonly #url: string | undefined;
  readonly #log: (message: string) => void;
  #sha: string;
  /** How the run ended, once it has. */
  #ending: CommitStatus | undefined;
  /** Pending writes not yet answered per commit, which could land after a terminal status. */
  readonly #inFlight = new Map<string, Set<Promise<void>>>();

  constructor(options: {
    forge: Forge;
    sha: string;
    url?: string;
    log: (message: string) => void;
  }) {
    this.#forge = options.forge;
    this.#sha = options.sha;
    this.#url = options.url;
    this.#log = options.log;
  }

  /** The published head, excluding any local-only dry-run commits. */
  get head(): string {
    return this.#sha;
  }

  /** Show the same step in the log and on the latest pushed commit. */
  async round(round: number, step: string, sha?: string): Promise<void> {
    const description = `Round ${round}: ${step}`;
    if (!this.#ending) {
      this.#log(description);
    }
    await this.working(description, sha);
  }

  /**
   * The run is still going; with a sha, the pull request has moved to that commit. A push that
   * lands after the run ended, as when it was cancelled mid-push, gets the ending instead.
   */
  async working(description: string, sha = this.#sha): Promise<void> {
    // Move before either write so cancellation always targets the new head.
    const previous = this.#sha;
    this.#sha = sha;
    if (this.#ending) {
      if (sha !== previous) {
        await this.#write(sha, this.#ending);
      }
      return;
    }

    const superseded =
      sha !== previous
        ? this.#finish(previous, {
            state: "success",
            description: `Superseded by ${sha.slice(0, 7)}`,
          })
        : undefined;
    const pending = this.#writePending(sha, description);
    await Promise.all([superseded, pending]);
  }

  /**
   * The pull request moved to `sha`, before any step that cancellation could interrupt. A later
   * `working` or `round` on the same commit adds the description; an ended run marks it ended.
   */
  async moved(sha: string): Promise<void> {
    const previous = this.#sha;
    if (sha === previous) {
      return;
    }
    this.#sha = sha;
    if (this.#ending) {
      await this.#write(sha, this.#ending);
      return;
    }
    await this.#finish(previous, {
      state: "success",
      description: `Superseded by ${sha.slice(0, 7)}`,
    });
  }

  /**
   * The run is over: finished, or stopped by something it couldn't handle or a cancellation.
   * The first ending stands, and later updates are ignored.
   */
  async done(verdict: "success" | "failure", description: string): Promise<void> {
    await this.#end(verdict, description);
  }

  async failed(description: string): Promise<void> {
    await this.#end("error", description);
  }

  async #end(state: CommitStatus["state"], description: string): Promise<void> {
    if (this.#ending) {
      return;
    }
    this.#ending = { state, description };
    await this.#finish(this.#sha, this.#ending);
  }

  /** Keep the terminal write and any retry on the same commit, even if a later push lands. */
  async #finish(sha: string, status: CommitStatus): Promise<void> {
    const earlier = [...(this.#inFlight.get(sha) ?? [])];
    await this.#write(sha, status);

    // An earlier write answered after this one could have replaced it, so set the ending again
    if (earlier.length > 0) {
      await Promise.all(earlier);
      await this.#write(sha, status);
    }
  }

  async #writePending(sha: string, description: string): Promise<void> {
    const write = this.#write(sha, { state: "pending", description });
    let pending = this.#inFlight.get(sha);
    if (!pending) {
      pending = new Set();
      this.#inFlight.set(sha, pending);
    }
    pending.add(write);
    try {
      await write;
    } finally {
      pending.delete(write);
      if (pending.size === 0) {
        this.#inFlight.delete(sha);
      }
    }
  }

  async #write(sha: string, status: CommitStatus): Promise<void> {
    try {
      await this.#forge.setStatus(sha, { ...status, url: this.#url });
    } catch (error) {
      this.#log(`couldn't set the commit status: ${(error as Error).message}`);
    }
  }
}
