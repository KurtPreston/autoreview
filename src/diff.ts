/** Unified diff assembly, path quoting, per-file stats, and prompt formatting. */
import { clip } from "./prompts.ts";

/** One file entry from a pull request file list, as GitHub's REST API returns it. */
export interface PullFile {
  filename: string;
  previous_filename?: string;
  status: string;
  additions?: number;
  deletions?: number;
  changes?: number;
  patch?: string;
}

/** Per-file change summary extracted from a unified diff. */
export interface FileDiffStat {
  path: string;
  previousPath?: string;
  added: number;
  removed: number;
  hasHunks: boolean;
  omitted: boolean;
}

/** Cap on the changed-files list included above a truncated diff in prompts. */
const FILE_LIST_LIMIT = 30_000;
const HUNK_RE = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const OMITTED_RE = /^patch omitted(?: \(\+(\d+)\/-(\d+)\))?$/;

function formatOmitted(added = 0, removed = 0): string {
  return added > 0 || removed > 0 ? `patch omitted (+${added}/-${removed})` : "patch omitted";
}

const ESCAPES: Record<number, string> = {
  7: "\\a",
  8: "\\b",
  9: "\\t",
  10: "\\n",
  11: "\\v",
  12: "\\f",
  13: "\\r",
  34: '\\"',
  92: "\\\\",
};

const UNESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
};

/** Encode a path with git's C-style quoting when it contains quotes, backslashes, control chars, or non-ASCII bytes. */
export function quoteGitPath(path: string, force = false): string {
  // oxlint-disable-next-line no-control-regex
  if (!force && !/[^\x20-\x7e]|["\\]/.test(path)) {
    return path;
  }
  let out = '"';
  for (const byte of Buffer.from(path, "utf8")) {
    if (byte in ESCAPES) {
      out += ESCAPES[byte];
    } else if (byte < 0x20 || byte >= 0x7f) {
      out += `\\${byte.toString(8).padStart(3, "0")}`;
    } else {
      out += String.fromCharCode(byte);
    }
  }
  return `${out}"`;
}

/** Decode a path as git writes it, unquoting a C-style quoted one. */
export function unquoteGitPath(path: string): string {
  if (!(path.length >= 2 && path.startsWith('"') && path.endsWith('"'))) {
    return path;
  }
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
      bytes.push(...(next in UNESCAPES ? [UNESCAPES[next]] : Buffer.from(next, "utf8")));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Reconstruct a unified diff from per-file pull request entries. Files without a `patch`
 * (binary files, zero-change renames, or individually oversized files) keep their headers so
 * `changedFiles()` sees them, while omitting `+++`/hunks so `diffLines()` won't anchor on them.
 */
export function assembleDiff(files: PullFile[]): string {
  const lines: string[] = [];
  for (const file of files) {
    const oldName = file.previous_filename ?? file.filename;
    const newName = file.filename;

    // If one side is quoted and the other holds spaces, quote both so header parsers split cleanly
    let aHeader = quoteGitPath(`a/${oldName}`);
    let bHeader = quoteGitPath(`b/${newName}`);
    if (aHeader.startsWith('"') && !bHeader.startsWith('"') && /\s/.test(bHeader)) {
      bHeader = quoteGitPath(`b/${newName}`, true);
    } else if (bHeader.startsWith('"') && !aHeader.startsWith('"') && /\s/.test(aHeader)) {
      aHeader = quoteGitPath(`a/${oldName}`, true);
    }
    lines.push(`diff --git ${aHeader} ${bHeader}`);

    if (file.status === "renamed" && file.previous_filename) {
      lines.push(`rename from ${quoteGitPath(file.previous_filename)}`);
      lines.push(`rename to ${quoteGitPath(file.filename)}`);
    } else if (file.status === "copied" && file.previous_filename) {
      lines.push(`copy from ${quoteGitPath(file.previous_filename)}`);
      lines.push(`copy to ${quoteGitPath(file.filename)}`);
    }

    if (file.patch) {
      lines.push(`--- ${file.status === "added" ? "/dev/null" : quoteGitPath(`a/${oldName}`)}`);
      lines.push(`+++ ${file.status === "removed" ? "/dev/null" : quoteGitPath(`b/${newName}`)}`);
      lines.push(file.patch.replace(/\n$/, ""));
    } else {
      const additions = file.additions ?? 0;
      const deletions = file.deletions ?? 0;
      const hasCounts = additions > 0 || deletions > 0;
      const pureMove =
        (file.status === "renamed" || file.status === "copied" || file.status === "unchanged") &&
        !hasCounts &&
        (file.changes ?? 0) === 0;
      if (!pureMove) {
        lines.push(formatOmitted(additions, deletions));
      }
    }
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

/**
 * Stream lines from `git diff` into a bounded unified diff. Keeps complete file patches up to
 * `maxChars` total patch characters; files whose patch would exceed the remaining budget retain
 * their headers and a `patch omitted` line so file discovery and per-file stats stay complete
 * without splitting hunks or buffering unbounded patch output.
 */
export class BoundedDiffCollector {
  readonly #maxChars: number;
  readonly #out: string[] = [];
  #keptPatchChars = 0;

  #hasFile = false;
  #headers: string[] = [];
  #patch: string[] = [];
  #patchChars = 0;
  #inPatch = false;
  #omitted = false;
  #added = 0;
  #removed = 0;
  #oldLeft = 0;
  #newLeft = 0;

  constructor(maxChars: number) {
    this.#maxChars = maxChars;
  }

  /** Whether we are inside an omitted hunk where only the leading line marker matters. */
  skippingHunkLine(): boolean {
    return this.#omitted && (this.#oldLeft > 0 || this.#newLeft > 0);
  }

  /**
   * Drop the current file's patch buffer early if a single huge hunk line already exceeds the
   * remaining budget, avoiding buffering that line before its newline arrives.
   */
  omitIfHunkExceeds(lineLength: number): boolean {
    if (
      !this.#omitted &&
      (this.#oldLeft > 0 || this.#newLeft > 0) &&
      this.#keptPatchChars + this.#patchChars + lineLength + 1 > this.#maxChars
    ) {
      this.#omitted = true;
      this.#patch = [];
      return true;
    }
    return false;
  }

  push(line: string): void {
    if (this.#oldLeft > 0 || this.#newLeft > 0) {
      if (line.startsWith("+")) {
        this.#added++;
        this.#newLeft--;
      } else if (line.startsWith("-")) {
        this.#removed++;
        this.#oldLeft--;
      } else if (line.startsWith(" ") || line === "") {
        this.#oldLeft--;
        this.#newLeft--;
      }
      this.#pushPatchLine(line);
      return;
    }

    if (line.startsWith("diff --git ")) {
      this.#flush();
      this.#hasFile = true;
      this.#headers = [line];
      this.#patch = [];
      this.#patchChars = 0;
      this.#inPatch = false;
      this.#omitted = false;
      this.#added = 0;
      this.#removed = 0;
      return;
    }

    const hunk = HUNK_RE.exec(line);
    if (hunk) {
      this.#oldLeft = Number(hunk[1] ?? 1);
      this.#newLeft = Number(hunk[3] ?? 1);
      this.#inPatch = true;
      this.#pushPatchLine(line);
      return;
    }

    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      this.#inPatch = true;
      this.#pushPatchLine(line);
      return;
    }

    if (this.#inPatch) {
      this.#pushPatchLine(line);
    } else if (this.#hasFile) {
      this.#headers.push(line);
    }
  }

  finish(): string {
    this.#flush();
    return this.#out.length > 0 ? `${this.#out.join("\n")}\n` : "";
  }

  #pushPatchLine(line: string): void {
    if (this.#omitted) {
      return;
    }
    this.#patchChars += line.length + 1;
    if (this.#keptPatchChars + this.#patchChars > this.#maxChars) {
      this.#omitted = true;
      this.#patch = [];
      return;
    }
    this.#patch.push(line);
  }

  #flush(): void {
    if (!this.#hasFile) {
      return;
    }
    this.#out.push(this.#headers.join("\n"));
    if (this.#omitted) {
      this.#out.push(formatOmitted(this.#added, this.#removed));
    } else if (this.#patch.length > 0) {
      this.#out.push(this.#patch.join("\n"));
      this.#keptPatchChars += this.#patchChars;
    }
  }
}

/**
 * Stream lines from a unified diff and record new-side line numbers shown in hunks.
 * When `wanted` is provided, only those line numbers per path are retained.
 */
export class DiffLinesCollector {
  readonly files = new Map<string, Set<number>>();
  readonly #context: boolean;
  readonly #wanted?: ReadonlyMap<string, ReadonlySet<number>>;
  #path?: string;
  #lines?: Set<number>;
  #next = 0;
  #oldLeft = 0;
  #newLeft = 0;

  constructor(context = true, wanted?: ReadonlyMap<string, ReadonlySet<number>>) {
    this.#context = context;
    this.#wanted = wanted;
  }

  /** Whether we are inside a hunk where only the leading line marker matters. */
  inHunk(): boolean {
    return this.#oldLeft > 0 || this.#newLeft > 0;
  }

  push(text: string): void {
    // Inside a hunk, count new-side lines: added and context lines advance, removed ones don't
    if (this.#oldLeft > 0 || this.#newLeft > 0) {
      if (text.startsWith("+")) {
        this.#record(this.#next);
        this.#next++;
        this.#newLeft--;
      } else if (text.startsWith("-")) {
        this.#oldLeft--;
      } else if (text.startsWith(" ") || text === "") {
        if (this.#context) {
          this.#record(this.#next);
        }
        this.#next++;
        this.#oldLeft--;
        this.#newLeft--;
      }
      return;
    }

    // A file's new path starts its section; deleted files have none
    if (text.startsWith("+++ ")) {
      const path = unquoteGitPath(text.slice(4).replace(/\t$/, "")).replace(/^b\//, "");
      this.#path = path === "/dev/null" ? undefined : path;
      this.#lines = undefined;
      if (this.#path && !this.#wanted) {
        this.#lines = this.files.get(this.#path) ?? new Set();
        this.files.set(this.#path, this.#lines);
      }
      return;
    }

    // A hunk header gives the new side's first line and both sides' lengths
    const hunk = HUNK_RE.exec(text);
    if (hunk) {
      this.#oldLeft = Number(hunk[1] ?? 1);
      this.#next = Number(hunk[2]);
      this.#newLeft = Number(hunk[3] ?? 1);
    }
  }

  #record(line: number): void {
    if (!this.#path) {
      return;
    }
    if (this.#wanted && !this.#wanted.get(this.#path)?.has(line)) {
      return;
    }
    if (!this.#lines) {
      this.#lines = this.files.get(this.#path) ?? new Set();
      this.files.set(this.#path, this.#lines);
    }
    this.#lines.add(line);
  }
}

/**
 * The lines of each file's new side that a unified diff shows: added lines,
 * and with `context` also unchanged lines inside hunks. Reviews can only
 * anchor comments to these.
 */
export function diffLines(diff: string, context = true): Map<string, Set<number>> {
  const collector = new DiffLinesCollector(context);
  for (const text of diff.split("\n")) {
    collector.push(text);
  }
  return collector.files;
}

/** Per-file additions, deletions, and rename metadata parsed from a unified diff. */
export function diffStats(diff: string): FileDiffStat[] {
  const stats: FileDiffStat[] = [];
  let current: FileDiffStat | undefined;
  let sawPlus = false;
  let oldLeft = 0;
  let newLeft = 0;

  for (const text of diff.split("\n")) {
    // Inside a hunk, count additions/deletions and ignore lines that look like diff headers
    if (oldLeft > 0 || newLeft > 0) {
      if (text.startsWith("+")) {
        if (current) {
          current.added++;
        }
        newLeft--;
      } else if (text.startsWith("-")) {
        if (current) {
          current.removed++;
        }
        oldLeft--;
      } else if (text.startsWith(" ") || text === "") {
        oldLeft--;
        newLeft--;
      }
      continue;
    }

    const hunk = HUNK_RE.exec(text);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      newLeft = Number(hunk[3] ?? 1);
      if (current) {
        current.hasHunks = true;
      }
      continue;
    }

    if (text.startsWith("diff --git ")) {
      const paths = headerPaths(text.slice("diff --git ".length));
      current = {
        path: paths.at(-1) ?? "",
        previousPath: paths.length === 2 && paths[0] !== paths[1] ? paths[0] : undefined,
        added: 0,
        removed: 0,
        hasHunks: false,
        omitted: false,
      };
      sawPlus = false;
      stats.push(current);
      continue;
    }

    const renameFrom = /^(?:rename|copy) from (.+)$/.exec(text);
    if (renameFrom && current) {
      current.previousPath = unquoteGitPath(renameFrom[1]);
      continue;
    }
    const renameTo = /^(?:rename|copy) to (.+)$/.exec(text);
    if (renameTo && current) {
      current.path = unquoteGitPath(renameTo[1]);
      continue;
    }

    const omitted = OMITTED_RE.exec(text);
    if (omitted && current) {
      current.omitted = true;
      if (omitted[1] !== undefined && omitted[2] !== undefined) {
        current.added = Number(omitted[1]);
        current.removed = Number(omitted[2]);
      }
      continue;
    }

    const minus = /^--- (.+?)\t?$/.exec(text);
    if (minus) {
      if (!current || sawPlus || current.hasHunks) {
        current = { path: "", added: 0, removed: 0, hasHunks: false, omitted: false };
        sawPlus = false;
        stats.push(current);
      }
      const raw = unquoteGitPath(minus[1]);
      if (raw.startsWith("a/")) {
        const oldPath = raw.slice(2);
        if (!current.path) {
          current.path = oldPath;
        } else if (current.path !== oldPath) {
          current.previousPath ??= oldPath;
        }
      }
      continue;
    }

    const plus = /^\+\+\+ (.+?)\t?$/.exec(text);
    if (plus && current) {
      sawPlus = true;
      const raw = unquoteGitPath(plus[1]);
      if (raw.startsWith("b/")) {
        const newPath = raw.slice(2);
        if (current.path && current.path !== newPath) {
          current.previousPath ??= current.path;
        }
        current.path = newPath;
      }
    }
  }

  return stats.filter((entry) => entry.path !== "");
}

/**
 * Every path a unified diff touches, on either side, including renames, copies, and binary,
 * mode-only or empty changes, which only git's extended headers name.
 */
export function changedFiles(diff: string): string[] {
  const paths = new Set<string>();
  for (const stat of diffStats(diff)) {
    if (stat.previousPath) {
      paths.add(stat.previousPath);
    }
    paths.add(stat.path);
  }
  return [...paths];
}

/**
 * Format a unified diff for a prompt. Short complete diffs render as a single fenced diff block;
 * diffs over `limit` or with omitted file patches prepend a per-file summary so the agent can
 * selectively inspect remaining or omitted files with `git diff <range> -- <path>`.
 */
export function formatDiff(
  diff: string,
  { limit, range }: { limit: number; range: string },
): string {
  const stats = diffStats(diff);
  const omitted = stats.filter((stat) => stat.omitted);
  if (diff.length <= limit && omitted.length === 0) {
    return `\`\`\`diff\n${diff}\n\`\`\``;
  }

  if (diff.length <= limit) {
    const noun = omitted.length === 1 ? "file" : "files";
    const intro = `Patches were omitted for ${omitted.length} ${noun} below. Inspect them with \`git diff ${range} -- <path>\` (or \`git diff --stat ${range}\`) before finishing.`;
    return [intro, formatFileList(omitted, range), `\`\`\`diff\n${diff}\n\`\`\``].join("\n\n");
  }

  const clipped = clip(diff, limit, `run git diff ${range} -- <path> to inspect remaining files`);
  const fence = `\`\`\`diff\n${clipped}\n\`\`\``;
  if (stats.length === 0) {
    return [
      `The diff is ${diff.length} characters, so only the first ${limit} characters are shown below. Inspect the rest with \`git diff ${range}\`.`,
      fence,
    ].join("\n\n");
  }

  const noun = stats.length === 1 ? "file" : "files";
  const omittedNote =
    omitted.length > 0
      ? ` (${omitted.length} with omitted ${omitted.length === 1 ? "patch" : "patches"})`
      : "";
  const intro = `The diff is ${diff.length} characters across ${stats.length} ${noun}${omittedNote}, so only the first ${limit} characters are shown below. Inspect the remaining files with \`git diff ${range} -- <path>\` (or \`git diff --stat ${range}\`) before finishing.`;
  return [intro, formatFileList(stats, range), fence].join("\n\n");
}

function formatFileList(entries: FileDiffStat[], range: string): string {
  const lines: string[] = [];
  let length = 0;
  let shown = 0;
  for (const stat of entries) {
    let counts: string;
    if (stat.hasHunks) {
      counts = `+${stat.added}/-${stat.removed}`;
    } else if (stat.omitted) {
      counts =
        stat.added > 0 || stat.removed > 0
          ? `+${stat.added}/-${stat.removed}, patch omitted`
          : "patch omitted";
    } else {
      counts = "no patch hunks";
    }
    const detail = stat.previousPath ? `renamed from \`${stat.previousPath}\`, ${counts}` : counts;
    const line = `- \`${stat.path}\` (${detail})`;
    if (length + line.length + 1 > FILE_LIST_LIMIT) {
      break;
    }
    lines.push(line);
    length += line.length + 1;
    shown++;
  }
  if (shown < entries.length) {
    const remaining = entries.length - shown;
    lines.push(
      `… (${remaining} more file${remaining === 1 ? "" : "s"}; run \`git diff --stat ${range}\` for the full list)`,
    );
  }
  return lines.join("\n");
}

/** Extract `[a, b]` or `[same]` paths from the remainder of a `diff --git` line. */
function headerPaths(rest: string): string[] {
  if (rest.startsWith('"') || rest.endsWith('"')) {
    const match = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/.exec(rest);
    return match
      ? [match[1], match[2]]
          .map(unquoteGitPath)
          .filter((path) => /^[ab]\//.test(path))
          .map((path) => path.slice(2))
      : [];
  }
  const half = (rest.length - 1) / 2;
  const a = rest.slice(0, half);
  const b = rest.slice(half + 1);
  return a.startsWith("a/") && b.startsWith("b/") && a.slice(2) === b.slice(2) ? [a.slice(2)] : [];
}
