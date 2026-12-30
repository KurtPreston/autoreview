import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { HostExecution, runCommand, spawnGroup, stopGroup, type Execution } from "./processes.ts";

const exec = promisify(execFile);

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

/** Run git in its own process group so an abort signal stops git and its helpers before returning. */
async function runGit(dir: string, args: string[], signal?: AbortSignal): Promise<string> {
  if (!signal) {
    return execGit(dir, ...args);
  }
  signal.throwIfAborted();
  const child = spawnGroup("git", ["-C", dir, ...args], { cwd: dir });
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

async function pushFrom(
  dir: string,
  branch: string,
  { commit = "HEAD", expected }: { commit?: string; expected?: string } = {},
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
        "origin",
        `${sha}:${ref}`,
      ],
      { env: { ...process.env, LC_ALL: "C" } },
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
    const remote = await execGit(dir, "ls-remote", "--refs", "origin", ref).catch(() => {
      throw new Error("Could not verify the remote branch after a rejected push.");
    });
    const exact = remote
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
      return pushFrom(this.#sourceDir, branch, { commit: sha, expected });
    }
    return pushFrom(this.#dir, branch, { commit, expected });
  }

  /** The diff between two commits, optionally only in some paths. */
  async diff(from: string, to: string, paths?: string[]): Promise<string> {
    return this.git("diff", "--no-color", `${from}..${to}`, ...(paths ? ["--", ...paths] : []));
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

/**
 * Every path a unified diff touches, on either side, including renames, copies, and binary,
 * mode-only or empty changes, which only git's extended headers name.
 */
export function changedFiles(diff: string): string[] {
  const paths = new Set<string>();
  let oldLeft = 0;
  let newLeft = 0;
  for (const text of diff.split("\n")) {
    // Skip hunk bodies, whose lines can look like headers
    if (oldLeft > 0 || newLeft > 0) {
      if (text.startsWith("+")) {
        newLeft--;
      } else if (text.startsWith("-")) {
        oldLeft--;
      } else if (text.startsWith(" ") || text === "") {
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      newLeft = Number(hunk[2] ?? 1);
      continue;
    }

    // `diff --git a/x b/x` names files that have no `---` and `+++` lines
    if (text.startsWith("diff --git ")) {
      for (const path of gitHeaderPaths(text.slice("diff --git ".length))) {
        paths.add(path);
      }
      continue;
    }
    const side = /^(?:---|\+\+\+) (.+?)\t?$/.exec(text);
    if (side) {
      const path = unquote(side[1]);
      if (/^[ab]\//.test(path)) {
        paths.add(path.slice(2));
      }
      continue;
    }
    const moved = /^(?:rename|copy) (?:from|to) (.+)$/.exec(text);
    if (moved) {
      paths.add(unquote(moved[1]));
    }
  }
  return [...paths];
}

/** The paths in a `diff --git` header, when they can be told apart. */
function gitHeaderPaths(rest: string): string[] {
  // Quoted paths are unambiguous
  if (rest.startsWith('"') || rest.endsWith('"')) {
    const match = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/.exec(rest);
    return match
      ? [match[1], match[2]]
          .map(unquote)
          .filter((path) => /^[ab]\//.test(path))
          .map((path) => path.slice(2))
      : [];
  }

  // Unquoted paths may hold spaces, so only the same path on both sides is certain; renames
  // and copies name theirs again in their own headers
  const half = (rest.length - 1) / 2;
  const a = rest.slice(0, half);
  const b = rest.slice(half + 1);
  return a.startsWith("a/") && b.startsWith("b/") && a.slice(2) === b.slice(2) ? [a.slice(2)] : [];
}

/** A path as git writes it, decoding a C-style quoted one. */
function unquote(path: string): string {
  if (!(path.length >= 2 && path.startsWith('"') && path.endsWith('"'))) {
    return path;
  }
  const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
  const bytes: number[] = [];
  const chars = Array.from(path.slice(1, -1));
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] !== "\\") {
      bytes.push(...Buffer.from(chars[i], "utf8"));
      continue;
    }
    const octal = /^[0-7]{3}/.exec(chars.slice(i + 1, i + 4).join(""));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else {
      const next = chars[++i] ?? "";
      bytes.push(...(next in escapes ? [escapes[next]] : Buffer.from(next, "utf8")));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * The lines of each file's new side that a unified diff shows: added lines,
 * and with `context` also unchanged lines inside hunks. Reviews can only
 * anchor comments to these.
 */
export function diffLines(diff: string, context = true): Map<string, Set<number>> {
  const files = new Map<string, Set<number>>();
  let lines: Set<number> | undefined;
  let next = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const text of diff.split("\n")) {
    // Inside a hunk, count new-side lines: added and context lines advance, removed ones don't
    if (oldLeft > 0 || newLeft > 0) {
      if (text.startsWith("+")) {
        lines?.add(next);
        next++;
        newLeft--;
      } else if (text.startsWith("-")) {
        oldLeft--;
      } else if (text.startsWith(" ") || text === "") {
        if (context) {
          lines?.add(next);
        }
        next++;
        oldLeft--;
        newLeft--;
      }
      continue;
    }

    // A file's new path starts its section; deleted files have none
    if (text.startsWith("+++ ")) {
      const path = text.slice(4).replace(/^b\//, "");
      lines = path === "/dev/null" ? undefined : new Set();
      if (lines) {
        files.set(path, lines);
      }
      continue;
    }

    // A hunk header gives the new side's first line and both sides' lengths
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      next = Number(hunk[2]);
      newLeft = Number(hunk[3] ?? 1);
    }
  }
  return files;
}
