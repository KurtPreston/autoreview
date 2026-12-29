/** Folders' own `.autoreview.json` files, for the code under them. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_FILE, ConfigError, parseFolderConfig, type FolderConfig } from "./config.ts";
import { foldersOf, type Convention } from "./context.ts";
import type { Checkout } from "./git.ts";

/** A folder's file as it applies to the folder's code. */
export interface FolderSet extends FolderConfig {
  /**
   * The folder whose file it is in the starting commit: the folder itself, or the one it was
   * moved from.
   */
  source: string;
}

/**
 * Folder files read from the commit a run started at, so a fix can't change the checks it's
 * held to. A folder that took another's file word for word, that folder having lost it, was
 * moved there, and answers to that file for the rest of the run, whatever later fixes do to its
 * copy. Each file is read once. When that commit is the base rather than the head, a folder
 * only the base added since the branch forked was never the branch's to lose.
 */
export class FolderConfigs {
  readonly #checkout: Checkout;
  readonly #sha: string;
  readonly #head: string;
  readonly #parsed = new Map<string, Promise<FolderSet>>();
  readonly #trees = new Map<string, Promise<Map<string, string>>>();
  #branch?: Promise<Set<string>>;

  constructor(checkout: Checkout, sha: string, head: string = sha) {
    this.#checkout = checkout;
    this.#sha = sha;
    this.#head = head;
  }

  /** The files that apply to some paths: in their folders and those above, shallowest first. */
  async for(paths: string[]): Promise<FolderSet[]> {
    return this.#configs(foldersOf(paths));
  }

  /** Every folder's file in the starting commit, shallowest first. */
  async all(): Promise<FolderSet[]> {
    return this.#configs(await this.#folders());
  }

  async #configs(folders: string[]): Promise<FolderSet[]> {
    const starting = await this.#tree(this.#sha);
    const moves = await this.#moves();
    const found: FolderSet[] = [];
    for (const folder of folders) {
      const source = starting.has(folder) ? folder : moves.get(folder);
      if (source === undefined) {
        continue;
      }
      const key = `${source}\0${folder}`;
      if (!this.#parsed.has(key)) {
        this.#parsed.set(key, this.#load(source, folder));
      }
      found.push(await this.#parsed.get(key)!);
    }
    return found;
  }

  /**
   * The starting files of folders that are gone, no folder having taken their file word for
   * word, when some paths changed. Their code may have moved anywhere, even over files that
   * were already there and rewritten past recognition, so which checks it answers to can't be
   * told, and a fix to any path is held to every lost folder's.
   */
  async stranded(paths: string[]): Promise<FolderSet[]> {
    if (paths.length === 0) {
      return [];
    }
    const taken = new Set((await this.#moves()).values());
    const branch = await this.#branchFolders();
    return this.#configs(
      (await this.#folders()).filter(
        (folder) =>
          branch.has(folder) && !taken.has(folder) && !existsSync(join(this.#checkout.dir, folder)),
      ),
    );
  }

  /**
   * The starting commit's folders that the branch had at its head or where it forked from that
   * commit, with or without a file of their own there. The rest were added by the base alone, so
   * the branch can't have lost them.
   */
  async #branchFolders(): Promise<Set<string>> {
    this.#branch ??= (async () => {
      const starting = await this.#tree(this.#sha);
      if (this.#head === this.#sha) {
        return new Set(starting.keys());
      }
      const fork = (await this.#checkout.git("merge-base", this.#sha, this.#head)).trim();
      const had = [await this.#directories(this.#head), await this.#directories(fork)];
      return new Set([...starting.keys()].filter((folder) => had.some((dirs) => dirs.has(folder))));
    })();
    return this.#branch;
  }

  /** Every folder in a commit, whether or not it has a file. */
  async #directories(commit: string): Promise<Set<string>> {
    const listing = await this.#checkout.git("ls-tree", "-r", "-d", "-z", "--name-only", commit);
    return new Set(listing.split("\0").filter(Boolean));
  }

  /** The folders with a file in the starting commit, shallowest first. */
  async #folders(): Promise<string[]> {
    const folders = [...(await this.#tree(this.#sha)).keys()];
    return folders.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  }

  /**
   * The folders moved since `#sha`, each with the folder whose starting file it took. When `#sha`
   * differs from the starting head `#head` (trusted config), PR-side commits from `#sha` through
   * `#head` are replayed in topological order so moves on merged PR branches are preserved;
   * commits made during the run after `#head` are replayed along first-parent history so merge
   * commits contribute only their resulting tree and never intermediate base-only commits,
   * followed by the working tree. A folder without a starting file is moved from another once it
   * has that folder's starting file word for word, that folder has lost it, and no other folder
   * that lost an identical file could be its source. A move, once made, stays.
   */
  async #moves(): Promise<Map<string, string>> {
    const starting = await this.#tree(this.#sha);
    const prCommits =
      this.#sha === this.#head
        ? []
        : await this.#revList("--reverse", "--topo-order", `${this.#sha}..${this.#head}`);
    const runCommits = await this.#revList("--reverse", "--first-parent", `${this.#head}..HEAD`);
    const branch = await this.#branchFolders();
    const moves = new Map<string, string>();
    const replay = (present: Map<string, string>) => {
      const lost = [...branch].filter((folder) => !present.has(folder));
      for (const [folder, blob] of present) {
        if (starting.has(folder) || moves.has(folder)) {
          continue;
        }
        const sources = lost.filter((source) => starting.get(source) === blob);
        if (sources.length === 1) {
          moves.set(folder, sources[0]);
        }
      }
    };
    for (const commit of [...prCommits, ...runCommits]) {
      replay(await this.#tree(commit));
    }
    replay(await this.#workingTree());
    return moves;
  }

  async #revList(...args: string[]): Promise<string[]> {
    return (await this.#checkout.git("rev-list", ...args)).split("\n").filter(Boolean);
  }

  /** Each folder with a file in a commit, with the file's blob. A commit's is read once. */
  async #tree(commit: string): Promise<Map<string, string>> {
    if (!this.#trees.has(commit)) {
      this.#trees.set(
        commit,
        this.#checkout.git("ls-tree", "-r", "-z", commit).then((listing) => {
          const blobs = new Map<string, string>();
          for (const entry of listing.split("\0").filter(Boolean)) {
            const tab = entry.indexOf("\t");
            const folder = configFolder(entry.slice(tab + 1));
            if (folder !== undefined) {
              blobs.set(folder, entry.slice(0, tab).split(" ")[2]);
            }
          }
          return blobs;
        }),
      );
    }
    return this.#trees.get(commit)!;
  }

  /** Each folder with a file in the working tree, with the blob the file would commit as. */
  async #workingTree(): Promise<Map<string, string>> {
    const listing = await this.#checkout.git(
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
    );
    const paths = [
      ...new Set(
        listing
          .split("\0")
          .filter((path) => configFolder(path) !== undefined)
          .filter((path) => existsSync(join(this.#checkout.dir, path))),
      ),
    ];
    if (paths.length === 0) {
      return new Map();
    }
    const blobs = (await this.#checkout.git("hash-object", "--", ...paths)).trim().split("\n");
    return new Map(paths.map((path, index) => [configFolder(path)!, blobs[index]]));
  }

  /** The starting file of `source`, applied to `folder`. */
  async #load(source: string, folder: string): Promise<FolderSet> {
    const text = await this.#checkout.git("show", `${this.#sha}:${source}/${CONFIG_FILE}`);

    // Name the file when it isn't JSON, as for any other mistake in it
    const path = `${folder}/${CONFIG_FILE}`;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new ConfigError((error as Error).message, path);
    }
    return { ...parseFolderConfig(raw, folder), source };
  }
}

/** The folder a path is a folder's file in, or undefined when it isn't one. */
function configFolder(path: string): string | undefined {
  const suffix = `/${CONFIG_FILE}`;
  return path.endsWith(suffix) ? path.slice(0, -suffix.length) : undefined;
}

/**
 * The convention files to read: those `found` by name, then the context the folder files add,
 * each for the code under the folder whose file lists it. An entry is left out when the root's
 * `listed` context, which covers the whole repository, or another entry for the same file over
 * the same folder or one above it already covers it.
 */
export function folderContext(
  configs: FolderConfig[],
  listed: string[],
  found: Convention[],
): Convention[] {
  const all = [
    ...found,
    ...configs.flatMap(({ folder, context }) => context.map((path) => ({ path, folder }))),
  ];
  return all.filter(
    ({ path, folder }, index) =>
      !listed.includes(path) &&
      !all.some(
        (other, at) =>
          other.path === path &&
          (other.folder === folder ? at < index : folder.startsWith(`${other.folder}/`)),
      ),
  );
}
