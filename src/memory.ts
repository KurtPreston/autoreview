import type {
  Comment,
  CommitStatus,
  FailedCheck,
  Forge,
  NewComment,
  PullRequest,
  Thread,
} from "./forge.ts";
import { DiffTooLargeError, threadKey } from "./forge.ts";
import type { Checkout } from "./git.ts";

/** A pull request's state, held in memory. */
export interface Store {
  pr: PullRequest;
  stackParent?: Forge["stackParent"];
  diff: string;
  /** True when the forge refused to return the diff because it is too large. */
  diffUnavailable?: boolean;
  /** Overrides `diff`, such as to follow a dry run's local commits. */
  liveDiff?: () => Promise<string>;
  threads: Thread[];
  comments: Comment[];
  reviews: Comment[];
  /** Autoreview's latest status on each commit. */
  statuses?: Record<string, CommitStatus>;
  /** Failed CI checks on each commit. */
  failedChecks?: Record<string, FailedCheck[]>;
  nextId: number;
  /** Called with a description of every write, for dry runs. */
  onWrite?: (author: string, action: string, detail: string) => void;
}

/** Seed a store from a real forge's current state. */
export async function snapshot(forge: Forge, number: number): Promise<Store> {
  const pr = await forge.pullRequest(number);
  let diff = "";
  let diffUnavailable = false;
  try {
    diff = await forge.diff(number);
  } catch (error) {
    if (!(error instanceof DiffTooLargeError)) {
      throw error;
    }
    diffUnavailable = true;
  }
  let failedChecks: Record<string, FailedCheck[]> | undefined;
  if (forge.failedChecks) {
    try {
      failedChecks = { [pr.headSha]: await forge.failedChecks(pr.headSha) };
    } catch {
      // Best effort: a token without checks:read still lets a dry run proceed
    }
  }
  return {
    pr,
    stackParent: (pull) => forge.stackParent(pull),
    diff,
    ...(diffUnavailable ? { diffUnavailable } : {}),
    threads: await forge.threads(number),
    comments: await forge.comments(number),
    reviews: await forge.reviews(number),
    failedChecks,
    nextId: 1_000_000_000,
  };
}

/**
 * Have a store's diff follow commits in a checkout, as a push would, for a dry run, whose fixes
 * are committed but never pushed. Keeps the store's diff when the base isn't in the checkout.
 */
export function followCheckout(store: Store, checkout: Checkout): void {
  const { headSha, baseSha } = store.pr;
  store.liveDiff = async () => {
    if ((await checkout.head()) === headSha) {
      return store.diff;
    }
    try {
      return await checkout.git("diff", "--no-color", `${baseSha}...HEAD`);
    } catch {
      return store.diff;
    }
  };
}

/**
 * A forge that keeps everything in memory, for tests and dry runs. Several can
 * share one store, each posting as its own login, like the two bot accounts.
 */
export class MemoryForge implements Forge {
  readonly store: Store;
  readonly user: string;

  constructor(store: Store, user: string) {
    this.store = store;
    this.user = user;
  }

  async login(): Promise<string> {
    return this.user;
  }

  async pullRequest(): Promise<PullRequest> {
    return structuredClone(this.store.pr);
  }

  async stackParent(pr: PullRequest): Promise<number | undefined> {
    return this.store.stackParent?.(pr);
  }

  async diff(): Promise<string> {
    if (this.store.diffUnavailable) {
      throw new DiffTooLargeError("pull request diff is too large");
    }
    return this.store.liveDiff ? this.store.liveDiff() : this.store.diff;
  }

  async threads(): Promise<Thread[]> {
    return structuredClone(this.store.threads);
  }

  async comments(): Promise<Comment[]> {
    return structuredClone(this.store.comments);
  }

  async reviews(): Promise<Comment[]> {
    return structuredClone(this.store.reviews);
  }

  async review(
    _: number,
    review: { body: string; commit: string; comments: NewComment[] },
  ): Promise<void> {
    // Like Gitea, a comment on a line that already has a conversation joins it
    for (const comment of review.comments) {
      const key = threadKey(comment.path, comment.line, "new");
      let thread = this.store.threads.find((t) => t.key === key);
      const posted = this.#comment(comment.body);
      if (!thread) {
        thread = {
          id: String(posted.id),
          key,
          path: comment.path,
          line: comment.line,
          side: "new",
          resolved: false,
          comments: [],
        };
        this.store.threads.push(thread);
      }
      thread.comments.push(posted);
    }
    // The review's own body lives on the review, not in top-level conversation comments
    if (review.body.trim()) {
      this.store.reviews.push(this.#comment(review.body));
    }
    this.#log(
      "review",
      `${review.comments.length} comments at ${review.commit.slice(0, 7)}\n${review.body}`,
    );
    for (const comment of review.comments) {
      this.#log(`comment ${comment.path}:${comment.line}`, comment.body);
    }
  }

  async reply(_: number, thread: Thread, body: string): Promise<void> {
    this.#thread(thread).comments.push(this.#comment(body));
    this.#log(`reply ${thread.key}`, body);
  }

  async resolve(thread: Thread): Promise<void> {
    this.#thread(thread).resolved = true;
    this.#log(`resolve ${thread.key}`, "");
  }

  async reopen(thread: Thread): Promise<void> {
    this.#thread(thread).resolved = false;
    this.#log(`reopen ${thread.key}`, "");
  }

  async comment(_: number, body: string): Promise<void> {
    this.store.comments.push(this.#comment(body));
    this.#log("comment", body);
  }

  async addLabel(_: number, name: string): Promise<void> {
    if (!this.store.pr.labels.includes(name)) {
      this.store.pr.labels.push(name);
    }
    this.#log("label", `+${name}`);
  }

  async removeLabel(_: number, name: string): Promise<void> {
    this.store.pr.labels = this.store.pr.labels.filter((label) => label !== name);
    this.#log("label", `-${name}`);
  }

  async setStatus(sha: string, status: CommitStatus): Promise<void> {
    this.store.statuses ??= {};
    this.store.statuses[sha] = { ...status };
    this.#log(`status ${sha.slice(0, 7)}`, `${status.state}: ${status.description}`);
  }

  async failedChecks(sha: string): Promise<FailedCheck[]> {
    return structuredClone(this.store.failedChecks?.[sha] ?? []);
  }

  #thread(thread: Thread): Thread {
    const found = this.store.threads.find((t) => t.id === thread.id);
    if (!found) {
      throw new Error(`no thread ${thread.key}`);
    }
    return found;
  }

  #comment(body: string): Comment {
    const createdAt = new Date(
      Date.UTC(2026, 0, 1, 0, 0, this.store.nextId % 100_000),
    ).toISOString();
    return { id: this.store.nextId++, author: this.user, body, createdAt };
  }

  #log(action: string, detail: string): void {
    this.store.onWrite?.(this.user, action, detail);
  }
}
