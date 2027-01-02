/** What the deliberation needs from a code host, independent of which one. */

/** The forge refused to return a pull request's diff because it exceeds its size limit. */
export class DiffTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiffTooLargeError";
  }
}

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  author: string;
  draft: boolean;
  state: "open" | "closed";
  labels: string[];
  /** The head's name, for display and commit prefixes. */
  headRef: string;
  /** The branch to push fixes to; undefined when the head isn't a branch of this repository (deleted, or from a fork). */
  headBranch: string | undefined;
  headSha: string;
  baseRef: string;
  baseSha: string;
  /** Whether the forge reports merge conflicts against the base branch, when known. */
  conflicting?: boolean;
}

export interface Comment {
  id: number;
  author: string;
  /** Set when the author is an app or bot account, where the forge says so. */
  bot?: boolean;
  body: string;
  createdAt: string;
}

/** A conversation anchored to one line of one file. */
export interface Thread {
  /** The forge's handle for the conversation, used to reply to and resolve it. */
  id: string;
  /** Stable identity: the path and line, which is how hosts group a conversation. */
  key: string;
  path: string;
  line: number;
  /** Which side of the diff the line is on. */
  side: "new" | "old";
  resolved: boolean;
  resolvedBy?: string;
  /** Oldest first; the first opened the thread. */
  comments: Comment[];
}

/** An inline comment to post, on a line of the pull request's new side. */
export interface NewComment {
  path: string;
  line: number;
  body: string;
}

/** Where a run stands, shown with the pull request's checks on one commit. */
export interface CommitStatus {
  state: "pending" | "success" | "failure" | "error";
  description: string;
  /** Where to watch the run, when known. */
  url?: string;
}

/** A CI check on a commit that failed. */
export interface FailedCheck {
  /** The check's name or status context, such as `Checks / test`. */
  name: string;
  /** Short summary or description, when the forge provides one. */
  summary?: string;
  /** Output or clipped log from the failed check, when available. */
  output?: string;
  /** Where to view the failing check, when known. */
  url?: string;
}

/** The name autoreview's commit status goes by. */
export const STATUS_CONTEXT = "autoreview/deliberation";

/** Never point a reply or handoff at a rounded or missing forge ID. */
export function positiveId(id: number): number {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Expected a positive, safe integer forge ID, got ${id}`);
  }
  return id;
}

export interface Forge {
  /** The login this forge posts as. */
  login(): Promise<string>;
  pullRequest(number: number): Promise<PullRequest>;
  /** Open pull requests targeting `base`, where the forge can list them. */
  openPullRequests?(base: string): Promise<PullRequest[]>;
  /** Another open pull request whose same-repository head is this one's base. */
  stackParent(pr: PullRequest): Promise<number | undefined>;
  /** The pull request's unified diff against its base. */
  diff(number: number): Promise<string>;
  /** Review threads, oldest first. */
  threads(number: number): Promise<Thread[]>;
  /** Top-level conversation comments, oldest first. */
  comments(number: number): Promise<Comment[]>;
  /** Submitted pull request review bodies, oldest first. */
  reviews(number: number): Promise<Comment[]>;
  /** Post a review as one batch: a summary and inline comments. */
  review(
    number: number,
    review: { body: string; commit: string; comments: NewComment[] },
  ): Promise<void>;
  reply(number: number, thread: Thread, body: string): Promise<void>;
  resolve(thread: Thread): Promise<void>;
  /** Mark a resolved thread unresolved again. */
  reopen(thread: Thread): Promise<void>;
  comment(number: number, body: string): Promise<void>;
  addLabel(number: number, name: string): Promise<void>;
  removeLabel(number: number, name: string): Promise<void>;
  /** Set autoreview's status on a commit, replacing the one it set before. */
  setStatus(sha: string, status: CommitStatus): Promise<void>;
  /** Failed CI checks on a commit, excluding autoreview's own status and workflow. */
  failedChecks?(sha: string): Promise<FailedCheck[]>;
  /** Start a workflow by file name on a branch, optionally with dispatch inputs. */
  dispatch?(workflow: string, ref: string, inputs?: Record<string, string>): Promise<void>;
}

/** Build a thread key from where a conversation sits. */
export function threadKey(path: string, line: number, side: "new" | "old"): string {
  return `${path}:${side === "new" ? "+" : "-"}${line}`;
}

/** Encode each slash-separated segment of a Git branch or ref name for REST paths. */
export function encodeRefPath(ref: string): string {
  return ref.split("/").map(encodeURIComponent).join("/");
}
