/** Unified diff assembly, path quoting, per-file stats, and prompt formatting. */
import { clip } from "./prompts.ts";

/** One file entry from a pull request file list, as GitHub's REST API returns it. */
export interface PullFile {
  filename: string;
  previous_filename?: string;
  status: string;
  patch?: string;
}

/** Per-file change summary extracted from a unified diff. */
export interface FileDiffStat {
  path: string;
  previousPath?: string;
  added: number;
  removed: number;
  hasHunks: boolean;
}

/** Cap on the changed-files list included above a truncated diff in prompts. */
const FILE_LIST_LIMIT = 30_000;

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
    }
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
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

    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      newLeft = Number(hunk[2] ?? 1);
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

    const minus = /^--- (.+?)\t?$/.exec(text);
    if (minus) {
      if (!current || sawPlus || current.hasHunks) {
        current = { path: "", added: 0, removed: 0, hasHunks: false };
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
 * Format a unified diff for a prompt. Short diffs render as a single fenced diff block;
 * diffs over `limit` prepend a per-file summary so the agent can selectively inspect
 * remaining files with `git diff <range> -- <path>`.
 */
export function formatDiff(
  diff: string,
  { limit, range }: { limit: number; range: string },
): string {
  if (diff.length <= limit) {
    return `\`\`\`diff\n${diff}\n\`\`\``;
  }
  const stats = diffStats(diff);
  const clipped = clip(diff, limit, `run git diff ${range} -- <path> to inspect remaining files`);
  const fence = `\`\`\`diff\n${clipped}\n\`\`\``;
  if (stats.length === 0) {
    return [
      `The diff is ${diff.length} characters, so only the first ${limit} characters are shown below. Inspect the rest with \`git diff ${range}\`.`,
      fence,
    ].join("\n\n");
  }

  const lines: string[] = [];
  let length = 0;
  let shown = 0;
  for (const stat of stats) {
    const counts = stat.hasHunks ? `+${stat.added}/-${stat.removed}` : "no patch hunks";
    const detail = stat.previousPath ? `renamed from \`${stat.previousPath}\`, ${counts}` : counts;
    const line = `- \`${stat.path}\` (${detail})`;
    if (length + line.length + 1 > FILE_LIST_LIMIT) {
      break;
    }
    lines.push(line);
    length += line.length + 1;
    shown++;
  }
  if (shown < stats.length) {
    const remaining = stats.length - shown;
    lines.push(
      `… (${remaining} more file${remaining === 1 ? "" : "s"}; run \`git diff --stat ${range}\` for the full list)`,
    );
  }

  const noun = stats.length === 1 ? "file" : "files";
  const intro = `The diff is ${diff.length} characters across ${stats.length} ${noun}, so only the first ${limit} characters are shown below. Inspect the remaining files with \`git diff ${range} -- <path>\` (or \`git diff --stat ${range}\`) before finishing.`;
  return [intro, lines.join("\n"), fence].join("\n\n");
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
