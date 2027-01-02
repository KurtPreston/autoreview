import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { BoundedDiffCollector, changedFiles, diffLines, DiffLinesCollector } from "./diff.ts";
import { HostExecution, runCommand, spawnGroup, stopGroup, type Execution } from "./processes.ts";

export { changedFiles, diffLines };

const exec = promisify(execFile);
/** Default cap on patch characters retained when streaming a local `git diff`. */
const DEFAULT_DIFF_BUDGET = 1024 * 1024;

/** Marks autoreview's own commits, whichever identity pushed them. */
export const TRAILER = { key: "Autoreview", value: "fixer" };
const COMMENT_TRAILER = "Autoreview-Comment";
const CONFLICT_TRAILER = "Autoreview-Conflict";
const CONFLICT_TRAILER_RE = /^Autoreview-Conflict:\s*([0-9a-f]{40,64})\s+([0-9a-f]{40,64})$/i;

/** Options for committing changes through a checkout. */
export interface CommitOptions {
  comments?: { id: number; body: string }[];
  /** Expected `[head, base]` parents for a conflict-resolution merge commit. */
  conflictMerge?: readonly [string, string];
}

/** The comment a fix commit answered, identified by its ID and body fingerprint. */
export interface FixedComment {
  id: number;
  fingerprint: string;
}

/** Stable SHA-256 fingerprint of a comment body, so in-place edits miss recovery. */
export function commentFingerprint(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

async function execGit(dir: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", dir, ...args], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/** Stream stdout from a git command line-by-line without an `execFile` buffer limit. */
async function streamGitLines(
  dir: string,
  args: string[],
  {
    onLine,
    canSkipTail = () => false,
  }: { onLine: (line: string) => void; canSkipTail?: (lineLength: number) => boolean },
): Promise<void> {
  const child = spawnGroup("git", args, { cwd: dir });
  let remainder = "";
  let stderr = "";

  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    let start = 0;
    let nl = chunk.indexOf("\n");
    while (nl !== -1) {
      const line =
        start === 0
          ? canSkipTail(remainder.length + nl) && remainder.length >= 16
            ? remainder
            : remainder + chunk.slice(0, nl)
          : chunk.slice(start, nl);
      remainder = "";
      onLine(line);
      start = nl + 1;
      nl = chunk.indexOf("\n", start);
    }
    if (start < chunk.length) {
      const tail = chunk.slice(start);
      if (canSkipTail(remainder.length + tail.length)) {
        if (remainder.length < 16) {
          remainder += tail.slice(0, 16 - remainder.length);
        }
      } else {
        remainder += tail;
      }
    }
  });
  child.stderr.setEncoding("utf8").on("data", (data: string) => {
    stderr = (stderr + data).slice(-4000);
  });

  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (code !== 0) {
    throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
  }
  if (remainder.length > 0) {
    onLine(remainder);
  }
}

/**
 * Stream `git diff --no-color` line-by-line without an `execFile` buffer limit, keeping
 * complete file headers for file discovery and bounding retained patch text to `maxChars`.
 */
async function streamGitDiff(
  dir: string,
  args: string[],
  maxChars = DEFAULT_DIFF_BUDGET,
): Promise<string> {
  const collector = new BoundedDiffCollector(maxChars);
  await streamGitLines(dir, ["diff", "--no-color", ...args], {
    onLine: (line) => collector.push(line),
    canSkipTail: (len) => collector.skippingHunkLine() || collector.omitIfHunkExceeds(len),
  });
  return collector.finish();
}

/** Run git in its own process group so an abort signal stops git and its helpers before returning. */
async function runGit(dir: string, args: string[], signal?: AbortSignal): Promise<string> {
  if (!signal) {
    return execGit(dir, ...args);
  }
  signal.throwIfAborted();
  const child = spawnGroup("git", args, { cwd: dir });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (data) => (stdout += data));
  child.stderr.setEncoding("utf8").on("data", (data) => (stderr = (stderr + data).slice(-4000)));
  const stop = () => stopGroup(child);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    signal.throwIfAborted();
    if (code !== 0) {
      throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
    }
    return stdout;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function hasCommit(dir: string, commit: string, signal?: AbortSignal): Promise<boolean> {
  if (commit.startsWith("-")) {
    return false;
  }
  try {
    await runGit(dir, ["cat-file", "-e", `${commit}^{commit}`], signal);
    return true;
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    return false;
  }
}

/** The server refused the fix without advancing the branch. */
export class PushRejected extends Error {}

/** Resolve a commit reference once to an immutable lowercase commit SHA. */
export async function resolveCommit(dir: string, commit: string): Promise<string> {
  if (commit.startsWith("-")) {
    throw new Error(`Invalid commit reference: ${commit}`);
  }
  return (await execGit(dir, "rev-parse", "--verify", `${commit}^{commit}`)).trim().toLowerCase();
}

/** Ephemeral credentials minted on demand for one git push operation. */
export interface PushAuth {
  /** Authoritative HTTP(S) remote URL to push to; falls back to `origin` when omitted. */
  remoteUrl?: string;
  acquire(): Promise<{
    username: string;
    token: string;
    release?: () => Promise<void>;
  }>;
}

async function resolvePushTarget(
  dir: string,
  remoteUrl?: string,
): Promise<{ target: string; origin: string }> {
  const candidate =
    remoteUrl !== undefined
      ? remoteUrl.trim()
      : (await execGit(dir, "remote", "get-url", "--push", "origin")).trim();
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      parsed.username = "";
      parsed.password = "";
      return { target: parsed.toString(), origin: parsed.origin };
    }
  } catch {
    // Not a valid HTTP(S) URL; handled below
  }
  throw new Error(
    remoteUrl !== undefined
      ? "Push authentication requires an HTTP(S) remote URL."
      : "Push authentication requires an HTTP(S) origin remote.",
  );
}

function gitPushEnv(options: {
  baseEnv: NodeJS.ProcessEnv;
  origin: string;
  target: string;
  username: string;
  token: string;
}): NodeJS.ProcessEnv {
  const { baseEnv, origin, target, username, token } = options;
  const env: NodeJS.ProcessEnv = { ...baseEnv, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
  const existing = /^\d+$/.test(baseEnv.GIT_CONFIG_COUNT ?? "")
    ? Number(baseEnv.GIT_CONFIG_COUNT)
    : 0;
  const basic = Buffer.from(`${username}:${token}`).toString("base64");
  const scoped = target.replace(/\/+$/, "");
  const entries: [string, string][] = [
    ["credential.helper", ""],
    ["http.extraheader", ""],
    [`http.${origin}.extraheader`, ""],
    [`http.${origin}/.extraheader`, ""],
    [`http.${scoped}.extraheader`, ""],
    [`http.${scoped}/.extraheader`, ""],
    [`http.${scoped}.extraheader`, `AUTHORIZATION: basic ${basic}`],
  ];
  for (let i = 0; i < entries.length; i++) {
    env[`GIT_CONFIG_KEY_${existing + i}`] = entries[i][0];
    env[`GIT_CONFIG_VALUE_${existing + i}`] = entries[i][1];
  }
  env.GIT_CONFIG_COUNT = String(existing + entries.length);
  return env;
}

async function pushFrom(
  dir: string,
  branch: string,
  {
    commit = "HEAD",
    expected,
    pushAuth,
  }: { commit?: string; expected?: string; pushAuth?: PushAuth } = {},
): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  const sha = await resolveCommit(dir, commit);
  const lease =
    expected?.toLowerCase() ?? (await execGit(dir, "rev-parse", `${sha}^`)).trim().toLowerCase();
  if (expected !== undefined) {
    try {
      if (lease.startsWith("-")) {
        throw new Error("Invalid expected commit.");
      }
      await execGit(dir, "merge-base", "--is-ancestor", lease, sha);
    } catch {
      throw new Error("Refusing a non-fast-forward push.");
    }
  }

  // Acquire ephemeral credentials when configured, keeping .git/config untouched
  let remote = "origin";
  let env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  let release: (() => Promise<void>) | undefined;
  if (pushAuth) {
    const resolved = await resolvePushTarget(dir, pushAuth.remoteUrl);
    const credentials = await pushAuth.acquire();
    remote = resolved.target;
    env = gitPushEnv({
      baseEnv: process.env,
      origin: resolved.origin,
      target: resolved.target,
      username: credentials.username,
      token: credentials.token,
    });
    release = credentials.release;
  }

  try {
    // `--force-with-lease=<ref>:<lease>` confirms the remote branch still exists at `lease`
    // and atomically guards the server update against intervening rewinds, advances, or deletion;
    // because `lease` is an ancestor of `sha`, the server only ever performs a fast-forward.
    await exec(
      "git",
      [
        "-C",
        dir,
        "push",
        "--porcelain",
        `--force-with-lease=${ref}:${lease}`,
        remote,
        `${sha}:${ref}`,
      ],
      { env },
    );
    return true;
  } catch (error) {
    // Only trust per-ref reports. Raw diagnostics can contain the authenticated origin URL.
    const report = error instanceof Error && "stdout" in error ? String(error.stdout) : "";
    const rejection = /^!\t[^\t\n]+\t\[(remote rejected|rejected)\]/m.exec(report);
    if (!rejection) {
      throw new Error(
        "Git push failed without a rejection report. Check connectivity and push access.",
      );
    }

    // A server-side hook can refuse a fast-forward, or lose a race with another writer.
    const { stdout: remoteRefs } = await exec(
      "git",
      ["-C", dir, "ls-remote", "--refs", remote, ref],
      { env, maxBuffer: 64 * 1024 * 1024 },
    ).catch(() => {
      throw new Error("Could not verify the remote branch after a rejected push.");
    });
    const exact = remoteRefs
      .split("\n")
      .find((line) => line.endsWith(`\t${ref}`))
      ?.split("\t", 1)[0]
      ?.toLowerCase();
    if (exact !== lease) {
      return false;
    } else if (rejection[1] === "remote rejected") {
      throw new PushRejected(
        "The server rejected this fix without moving the branch. Check repository rules and push permissions.",
      );
    }
    throw new Error("Git rejected the push but the remote branch has not moved.");
  } finally {
    await release?.();
  }
}

/**
 * Initialize `target` as a standalone checkout at `head`, fetching `head` and any present
 * `extra` commits from `source` without sharing remotes, credentials, or a linked worktree.
 */
export async function seedCheckout(
  source: Checkout,
  target: Checkout,
  {
    head,
    extra = [],
    signal,
  }: { head: string; extra?: (string | undefined)[]; signal?: AbortSignal },
): Promise<void> {
  signal?.throwIfAborted();
  const sourceDir = resolve(source.dir);
  await mkdir(target.dir);
  await runGit(target.dir, ["init", "--quiet"], signal);
  const commits = [head];
  for (const sha of extra) {
    signal?.throwIfAborted();
    if (sha && !commits.includes(sha) && (await hasCommit(sourceDir, sha, signal))) {
      commits.push(sha);
    }
  }
  await runGit(
    target.dir,
    ["fetch", "--quiet", "--no-write-fetch-head", sourceDir, ...commits],
    signal,
  );
  await runGit(target.dir, ["checkout", "--quiet", "--detach", head], signal);
  for (const key of ["user.name", "user.email"]) {
    const value = (
      await runGit(sourceDir, ["config", "--default", "", "--get", key], signal)
    ).trim();
    if (value) {
      await runGit(target.dir, ["config", key, value], signal);
    }
  }
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export interface CheckoutOptions {
  /** Injected for tests. */
  seed?: typeof seedCheckout;
  /** Remove a disposable checkout instead of resetting it in place when a run stops early. */
  dispose?: () => Promise<void>;
  /** Ephemeral credentials minted on demand when pushing from this checkout. */
  pushAuth?: PushAuth;
}

interface PendingIsolation {
  root?: string;
  stop: AbortController;
  done: Promise<void>;
}

/** Git and shell commands in one checkout. */
export class Checkout {
  readonly #sourceDir: string;
  readonly #isolatedRoots = new Set<string>();
  readonly #pendingIsolations = new Set<PendingIsolation>();
  readonly #replacedDirs = new Set<string>();
  readonly #seed: typeof seedCheckout;
  readonly #pushAuth?: PushAuth;
  #dir: string;
  #epoch = 0;
  #closing?: Promise<void>;
  readonly execution: Execution;
  /** Remove a disposable checkout instead of resetting it in place when a run stops early. */
  readonly dispose?: () => Promise<void>;

  constructor(
    dir: string,
    execution: Execution = new HostExecution(),
    options: CheckoutOptions = {},
  ) {
    this.#sourceDir = dir;
    this.#dir = dir;
    this.execution = execution;
    this.#seed = options.seed ?? seedCheckout;
    this.#pushAuth = options.pushAuth;
    this.dispose = options.dispose;
  }

  get dir(): string {
    return this.#dir;
  }

  /** Whether `isolate()` has moved this checkout to a fresh standalone repository. */
  get isolated(): boolean {
    return this.#dir !== this.#sourceDir;
  }

  /**
   * Environment for commands run in this checkout, rebasing `GITHUB_WORKSPACE` when it names a
   * checkout replaced by `isolate()`.
   */
  env(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const workspace = base.GITHUB_WORKSPACE;
    if (!workspace || this.#replacedDirs.size === 0) {
      return base;
    }
    if (!this.#replacedDirs.has(canonicalPath(workspace))) {
      return base;
    }
    return { ...base, GITHUB_WORKSPACE: this.#dir };
  }

  async git(...args: string[]): Promise<string> {
    return execGit(this.#dir, ...args);
  }

  /**
   * Move this checkout to a fresh standalone repository at `head` so any surviving host
   * process that still references the previous directory cannot modify future commits.
   */
  async isolate(
    head: string,
    extra: (string | undefined)[] = [],
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const epoch = this.#epoch;
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal;
    const pending: PendingIsolation = { stop, done: Promise.resolve() };
    const work = (async () => {
      signal.throwIfAborted();
      const root = await mkdtemp(join(tmpdir(), "autoreview-isolated-"));
      pending.root = root;
      const next = new Checkout(join(root, "repo"), this.execution);
      try {
        if (this.#epoch !== epoch || signal.aborted) {
          throw signal.reason ?? new Error("checkout closed");
        }
        await this.#seed(this, next, { head, extra, signal });
        if (this.#epoch !== epoch || signal.aborted) {
          throw signal.reason ?? new Error("checkout closed");
        }
      } catch (error) {
        await rm(root, { recursive: true, force: true });
        throw error;
      }
      this.#replacedDirs.add(canonicalPath(this.#dir));
      this.#isolatedRoots.add(root);
      this.#dir = next.dir;
    })();
    pending.done = work.then(
      () => {},
      () => {},
    );
    this.#pendingIsolations.add(pending);
    try {
      await work;
    } finally {
      this.#pendingIsolations.delete(pending);
    }
  }

  /** Remove any temporary checkouts created by `isolate()`, stopping any isolation in flight. */
  async close(): Promise<void> {
    if (this.#closing) {
      await this.#closing;
      if (this.#isolatedRoots.size === 0 && this.#pendingIsolations.size === 0) {
        return;
      }
    }
    const closing = this.#close().finally(() => {
      if (this.#closing === closing) {
        this.#closing = undefined;
      }
    });
    this.#closing = closing;
    await closing;
  }

  async #close(): Promise<void> {
    this.#epoch++;
    this.#dir = this.#sourceDir;
    this.#replacedDirs.clear();
    const pending = [...this.#pendingIsolations];
    for (const entry of pending) {
      entry.stop.abort(new Error("checkout closed"));
    }
    await Promise.all(pending.map((entry) => entry.done));
    const roots = new Set(this.#isolatedRoots);
    for (const entry of pending) {
      if (entry.root) {
        roots.add(entry.root);
      }
    }
    for (const root of roots) {
      await rm(root, { recursive: true, force: true });
      this.#isolatedRoots.delete(root);
    }
  }

  async head(): Promise<string> {
    return (await this.git("rev-parse", "HEAD")).trim();
  }

  /** Whether anything is changed or untracked. */
  async dirty(): Promise<boolean> {
    return (await this.git("status", "--porcelain")).trim() !== "";
  }

  /** Whether a merge is currently in progress in this checkout. */
  async merging(): Promise<boolean> {
    try {
      await this.git("rev-parse", "-q", "--verify", "MERGE_HEAD");
      return true;
    } catch {
      return false;
    }
  }

  /** Whether `ancestor` is already an ancestor of `descendant`. */
  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    try {
      await this.git("merge-base", "--is-ancestor", ancestor, descendant);
      return true;
    } catch {
      return false;
    }
  }

  /** The common merge base of two commits, or undefined for unrelated histories. */
  async mergeBase(a: string, b: string): Promise<string | undefined> {
    try {
      return (await this.git("merge-base", a, b)).trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Paths that conflict if `base` is merged into `head`, computed in memory without touching
   * the working tree. Returns an empty list when the merge is clean, or undefined when no
   * common merge base is available (such as in a shallow checkout or unrelated histories).
   */
  async conflictingFiles(head: string, base: string): Promise<string[] | undefined> {
    if (!(await this.mergeBase(head, base))) {
      return undefined;
    }
    try {
      await exec("git", [
        "-C",
        this.#dir,
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "-z",
        head,
        base,
      ]);
      return [];
    } catch (error) {
      const code =
        error instanceof Error && "code" in error ? (error as { code?: unknown }).code : undefined;
      if (code !== 1) {
        throw error;
      }
      const stdout = error instanceof Error && "stdout" in error ? String(error.stdout) : "";
      // Format with -z: `<tree-oid>\0<path1>\0<path2>\0...\0`
      const fields = stdout.split("\0").slice(1).filter(Boolean);
      return fields.length > 0 ? [...new Set(fields)].sort() : undefined;
    }
  }

  /**
   * Start merging `base` into the current HEAD without committing. Returns true when a merge
   * is in progress (with or without conflicts).
   */
  async startMerge(base: string): Promise<void> {
    try {
      await exec("git", ["-C", this.#dir, "merge", "--no-commit", "--no-ff", "--quiet", base], {
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (error) {
      const code =
        error instanceof Error && "code" in error ? (error as { code?: unknown }).code : undefined;
      if (code !== 1 || !(await this.merging())) {
        throw error;
      }
    }
  }

  /** Paths still marked unmerged in the index during a merge. */
  async unmerged(): Promise<string[]> {
    const raw = await this.git("diff", "--name-only", "--diff-filter=U", "-z");
    return [...new Set(raw.split("\0").filter(Boolean))].sort();
  }

  /**
   * Files with leftover Git conflict markers relative to `HEAD`. Checks both the index and the
   * working tree by default, or only the staged index when `staged` is true.
   */
  async conflictMarkerFiles({ staged = false }: { staged?: boolean } = {}): Promise<string[]> {
    const found = new Set<string>();
    const checks = staged
      ? [["diff", "--cached", "--check", "--no-color", "HEAD"]]
      : [
          ["diff", "--cached", "--check", "--no-color", "HEAD"],
          ["diff", "--check", "--no-color", "HEAD"],
        ];
    for (const args of checks) {
      try {
        await exec("git", ["-C", this.#dir, ...args], {
          maxBuffer: 64 * 1024 * 1024,
          env: { ...process.env, LC_ALL: "C" },
        });
      } catch (error) {
        const code =
          error instanceof Error && "code" in error
            ? (error as { code?: unknown }).code
            : undefined;
        if (code !== 2) {
          throw error;
        }
        const stdout = error instanceof Error && "stdout" in error ? String(error.stdout) : "";
        for (const line of stdout.split("\n")) {
          const match = /^(.+):\d+: leftover conflict marker$/.exec(line);
          if (match) {
            found.add(match[1]);
          }
        }
      }
    }
    return [...found].sort();
  }

  /** Raw parent SHAs of a commit object, unaffected by shallow grafts. */
  async parents(commit: string): Promise<string[]> {
    const raw = await this.git("cat-file", "commit", `${commit}^{commit}`);
    const header = raw.split("\n\n", 1)[0] ?? "";
    const list: string[] = [];
    for (const line of header.split("\n")) {
      const match = /^parent ([0-9a-f]+)$/i.exec(line);
      if (match) {
        list.push(match[1].toLowerCase());
      }
    }
    return list;
  }

  /** Throw away uncommitted changes, any in-progress merge, and untracked files. */
  async discard(): Promise<void> {
    if (await this.merging()) {
      await this.git("merge", "--abort").catch(() => {});
    }
    await this.git("reset", "--hard", "--quiet");
    await this.git("clean", "-fd", "--quiet");
  }

  /**
   * Commit everything with autoreview's trailer, returning the new commit, or undefined
   * when nothing changed. Refuses to commit while unmerged index entries remain so
   * `git add -A` cannot silently pick a working-tree version.
   */
  async commitAll(message: string, options: CommitOptions = {}): Promise<string | undefined> {
    if (!(await this.dirty())) {
      return undefined;
    }
    const unresolved = await this.unmerged();
    if (unresolved.length > 0) {
      throw new Error(`cannot commit with unmerged paths: ${unresolved.join(", ")}`);
    }
    await this.git("add", "-A");
    const trailers = ["--trailer", `${TRAILER.key}: ${TRAILER.value}`];
    for (const comment of options.comments ?? []) {
      trailers.push(
        "--trailer",
        `${COMMENT_TRAILER}: ${comment.id} ${commentFingerprint(comment.body)}`,
      );
    }
    if (options.conflictMerge !== undefined) {
      const [head, base] = options.conflictMerge;
      trailers.push(
        "--trailer",
        `${CONFLICT_TRAILER}: ${head.toLowerCase()} ${base.toLowerCase()}`,
      );
    }
    await this.git("commit", "--quiet", "--no-verify", "-m", message, ...trailers);
    return this.head();
  }

  /** The review comments this fix answered, even if posting stopped midway. */
  async fixedComments(commit: string): Promise<FixedComment[]> {
    if (!(await this.isOwn(commit))) {
      return [];
    }
    const format = `--format=%(trailers:key=${COMMENT_TRAILER},valueonly)`;
    const value = (await this.git("log", "-1", format, commit)).trim();
    return Array.from(value.matchAll(/^(\d+) +([0-9a-f]{64})$/gm), ([, id, fingerprint]) => ({
      id: Number(id),
      fingerprint,
    }));
  }

  /**
   * The `[head, base]` parents recorded in a conflict-resolution merge commit's trailer,
   * an empty array if a conflict trailer is present but malformed, or `undefined` when the
   * commit carries no conflict trailer or isn't autoreview's.
   */
  async conflictMerge(commit: string): Promise<string[] | undefined> {
    if (!(await this.isOwn(commit))) {
      return undefined;
    }
    const format = `--format=%(trailers:key=${CONFLICT_TRAILER})`;
    const raw = (await this.git("log", "-1", format, commit)).trim();
    if (!raw) {
      return undefined;
    }
    const match = CONFLICT_TRAILER_RE.exec(raw);
    return match ? [match[1].toLowerCase(), match[2].toLowerCase()] : [];
  }

  /** Whether a commit object is present in the local repository. */
  async hasCommit(commit: string): Promise<boolean> {
    return hasCommit(this.#dir, commit);
  }

  /** Whether a commit is one of autoreview's own, by its trailer. */
  async isOwn(commit: string): Promise<boolean> {
    const format = `--format=%(trailers:key=${TRAILER.key},valueonly)`;
    const values = await this.git("log", "-1", format, commit);
    return values.split("\n").some((value) => value.trim() === TRAILER.value);
  }

  /**
   * Push `commit` (defaulting to `HEAD`) to a branch, never forcing. Confirms the remote branch
   * still exists at `expected` (defaulting to the commit's first parent) and guards the update
   * against intervening movement. Returns false when the branch moved or was deleted.
   */
  async push(
    branch: string,
    { commit = "HEAD", expected }: { commit?: string; expected?: string } = {},
  ): Promise<boolean> {
    if (this.#dir !== this.#sourceDir) {
      const sha = await resolveCommit(this.#dir, commit);
      await execGit(
        this.#sourceDir,
        "fetch",
        "--quiet",
        "--no-write-fetch-head",
        resolve(this.#dir),
        sha,
      );
      return pushFrom(this.#sourceDir, branch, {
        commit: sha,
        expected,
        pushAuth: this.#pushAuth,
      });
    }
    return pushFrom(this.#dir, branch, { commit, expected, pushAuth: this.#pushAuth });
  }

  /** The diff between two commits, optionally only in some paths. */
  async diff(from: string, to: string, paths?: string[]): Promise<string> {
    return streamGitDiff(this.#dir, [`${from}..${to}`, ...(paths ? ["--", ...paths] : [])]);
  }

  /** The pull request diff against `base` (three-dot, from their merge-base to `to`). */
  async prDiff(base: string, to = "HEAD", options?: { maxChars?: number }): Promise<string> {
    return streamGitDiff(this.#dir, [`${base}...${to}`], options?.maxChars);
  }

  /**
   * The new-side line numbers shown by `git diff <range>` for `paths`, streamed without a
   * buffer limit. When `wanted` is given, only those line numbers per path are retained.
   */
  async diffLines(
    range: string,
    {
      paths,
      context = true,
      wanted,
    }: {
      paths?: string[];
      context?: boolean;
      wanted?: ReadonlyMap<string, ReadonlySet<number>>;
    } = {},
  ): Promise<Map<string, Set<number>>> {
    const collector = new DiffLinesCollector(context, wanted);
    const args = [
      "--literal-pathspecs",
      "diff",
      "--no-color",
      ...(context ? [] : ["-U0"]),
      range,
      ...(paths && paths.length > 0 ? ["--", ...paths] : []),
    ];
    await streamGitLines(this.#dir, args, {
      onLine: (line) => collector.push(line),
      canSkipTail: () => collector.inHunk(),
    });
    return collector.files;
  }

  /** Lines around one line of a file, numbered, or a note when the file is gone. */
  async excerpt(path: string, line: number, radius = 20): Promise<string> {
    let text: string;
    try {
      text = await readFile(join(this.dir, path), "utf8");
    } catch {
      return `(${path} doesn't exist at the head)`;
    }
    const lines = text.split("\n");
    const start = Math.max(1, line - radius);
    const end = Math.min(lines.length, line + radius);
    const width = String(end).length;
    return lines
      .slice(start - 1, end)
      .map((content, index) => `${String(start + index).padStart(width)}  ${content}`)
      .join("\n");
  }

  /**
   * Every path with uncommitted changes, including untracked files and both sides of a
   * rename.
   */
  async changed(): Promise<string[]> {
    // -z keeps paths unquoted; a rename's source follows its entry as a field of its own
    const fields = (await this.git("status", "--porcelain", "-z", "--untracked-files=all"))
      .split("\0")
      .filter(Boolean);
    const paths: string[] = [];
    for (let i = 0; i < fields.length; i++) {
      paths.push(fields[i].slice(3));
      if (/[RC]/.test(fields[i].slice(0, 2))) {
        paths.push(fields[++i]);
      }
    }
    return paths;
  }

  /**
   * Run a shell command in the checkout, or in `cwd` relative to it, returning whether it
   * passed and the tail of its output. Aborting the signal stops the command and everything it
   * started, then throws once they've stopped.
   */
  async check(
    command: string,
    { cwd = ".", signal }: { cwd?: string; signal?: AbortSignal } = {},
  ): Promise<{ ok: boolean; output: string }> {
    // Keep only what the tail could show, and a character more to tell it was cut
    let stdout = "";
    let stderr = "";
    const outcome = await runCommand(this.execution, {
      command: {
        kind: "check",
        bin: "sh",
        args: ["-c", command],
        cwd: join(this.dir, cwd),
        env: this.env(),
      },
      signal,
      onStdout: (chunk) => (stdout = (stdout + chunk).slice(-4001)),
      onStderr: (chunk) => (stderr = (stderr + chunk).slice(-4001)),
    });
    if (outcome.kind === "error") {
      if (this.execution.checkResult) {
        throw outcome.error;
      }
      return { ok: false, output: tail(outcome.error.message) };
    }
    let { code } = outcome;
    if (this.execution.checkResult) {
      ({ code, stderr } = this.execution.checkResult(code, stderr));
    }
    const output = tail(stdout + stderr);
    return {
      ok: code === 0,
      output: code === 0 || output ? output : `Command failed: ${command}`,
    };
  }
}

function tail(text: string, limit = 4000): string {
  return text.length > limit ? `…${text.slice(-limit)}` : text;
}
