import { readFile } from "node:fs/promises";
import { assembleDiff, type PullFile } from "./diff.ts";
import type {
  Comment,
  CommitStatus,
  FailedCheck,
  Forge,
  NewComment,
  PullRequest,
  Thread,
} from "./forge.ts";
import {
  DiffTooLargeError,
  encodeRefPath,
  positiveId,
  STATUS_CONTEXT,
  threadKey,
} from "./forge.ts";

/** Where a repository lives on GitHub, and who is asking. */
export interface GitHubOptions {
  /** REST root, such as `https://api.github.com` or `https://host/api/v3`. */
  api: string;
  /** GraphQL endpoint, such as `https://api.github.com/graphql`. */
  graphql: string;
  owner: string;
  repo: string;
  token: string;
  /** Injected for tests. */
  fetch?: typeof fetch;
}

/** The login the workflow's built-in token posts as; it can't read `/user` itself. */
export const ACTIONS_BOT = "github-actions[bot]";

/** The fields of GitHub's JSON responses we read. */
interface User {
  login: string;
}
interface RawPull {
  number: number;
  title: string;
  body: string | null;
  user: User;
  draft?: boolean;
  state: "open" | "closed";
  labels: { name: string }[];
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; sha: string; repo: { full_name: string } };
  mergeable?: boolean | null;
  mergeable_state?: string | null;
  changed_files?: number;
}
interface RawComment {
  id: number;
  body: string;
  user: (User & { type?: string }) | null;
  created_at: string;
}
interface RawReview {
  id: number;
  body: string | null;
  state: string;
  user: (User & { type?: string }) | null;
  submitted_at?: string | null;
}
interface RawThread {
  id: string;
  isResolved: boolean;
  resolvedBy?: User | null;
  path: string;
  line: number | null;
  originalLine: number | null;
  diffSide: "LEFT" | "RIGHT";
  comments: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: {
      fullDatabaseId: string | number | null;
      body: string;
      createdAt: string;
      author: (User & { __typename?: string }) | null;
    }[];
  };
}
interface ThreadPage {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: RawThread[];
      };
    };
  };
}
interface RawCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string | null;
  details_url?: string | null;
  app?: { slug?: string } | null;
  output?: { title?: string | null; summary?: string | null; text?: string | null } | null;
}
interface CheckRunPage {
  check_runs: RawCheckRun[];
}
interface RawCombinedStatus {
  statuses: {
    context: string;
    state: string;
    description: string | null;
    target_url: string | null;
  }[];
}

const PAGE = 100;
/** GitHub's `/pulls/{number}/files` endpoint caps responses at 3,000 files (30 pages of 100). */
const MAX_FILE_PAGES = 30;
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "action_required"]);
/** Maximum tail characters kept from a GitHub Actions job log. */
const LOG_TAIL = 12_000;
const QUERIES = new URL("./queries/", import.meta.url);

export class GitHub implements Forge {
  readonly options: GitHubOptions;
  readonly #fetch: typeof fetch;
  readonly #labels = new Set<string>();

  constructor(options: GitHubOptions) {
    this.options = options;
    this.#fetch = options.fetch ?? fetch;
  }

  async login(): Promise<string> {
    // The workflow's token belongs to an app installation, which has no user
    const response = await this.#send("GET", "/user");
    if (response.status === 401 || response.status === 403) {
      return ACTIONS_BOT;
    }
    return ((await (await this.#check("GET", "/user", response)).json()) as User).login;
  }

  async pullRequest(number: number): Promise<PullRequest> {
    const raw = await this.#json<RawPull>("GET", `${this.#repo}/pulls/${number}`);

    // GitHub's pull request payload caches base.sha and does not advance it once a base push
    // makes the pull request dirty, so resolve the live tip of base.ref when the branch exists.
    const baseSha = (await this.#branchSha(raw.base.ref)) ?? raw.base.sha;
    return this.#toPullRequest(raw, baseSha);
  }

  async openPullRequests(base: string): Promise<PullRequest[]> {
    const query = `state=open&base=${encodeURIComponent(base)}`;
    const pulls = await this.#pages<RawPull>(`${this.#repo}/pulls?${query}`);
    const baseSha = pulls.length > 0 ? await this.#branchSha(base) : undefined;
    return pulls.map((raw) => this.#toPullRequest(raw, baseSha ?? raw.base.sha));
  }

  /** Convert a GitHub REST pull request payload into the forge's PullRequest shape. */
  #toPullRequest(raw: RawPull, baseSha: string): PullRequest {
    const conflicting =
      raw.mergeable === false || raw.mergeable_state === "dirty"
        ? true
        : raw.mergeable === true
          ? false
          : undefined;

    // Fixes can only be pushed to a branch of this repository
    const own = raw.head.repo?.full_name === raw.base.repo.full_name;
    return {
      number: raw.number,
      title: raw.title,
      body: raw.body ?? "",
      author: raw.user.login,
      draft: raw.draft === true,
      state: raw.state,
      labels: raw.labels.map((label) => label.name),
      headRef: raw.head.ref,
      headBranch: own ? raw.head.ref : undefined,
      headSha: raw.head.sha,
      baseRef: raw.base.ref,
      baseSha,
      conflicting,
    };
  }

  /** Current tip commit of a branch, or undefined if the branch no longer exists. */
  async #branchSha(ref: string): Promise<string | undefined> {
    if (!ref) {
      return undefined;
    }
    const path = `${this.#repo}/branches/${encodeRefPath(ref)}`;
    const response = await this.#send("GET", path);
    if (response.status === 404) {
      return undefined;
    }
    const branch = (await (await this.#check("GET", path, response)).json()) as {
      commit?: { sha?: unknown };
    };
    const sha = typeof branch?.commit?.sha === "string" ? branch.commit.sha.trim() : "";
    if (!sha) {
      throw new Error(`GET ${path}: branch response missing commit.sha`);
    }
    return sha;
  }

  async stackParent(pr: PullRequest): Promise<number | undefined> {
    const head = encodeURIComponent(`${this.options.owner}:${pr.baseRef}`);
    const pulls = await this.#pages<RawPull>(`${this.#repo}/pulls?state=open&head=${head}`);
    return pulls.find(
      (p) =>
        p.number !== pr.number &&
        p.head.ref === pr.baseRef &&
        p.head.repo?.full_name === p.base.repo.full_name,
    )?.number;
  }

  async diff(number: number): Promise<string> {
    const path = `${this.#repo}/pulls/${number}`;
    const response = await this.#send("GET", path, { accept: "application/vnd.github.diff" });
    if (response.status === 406) {
      await response.body?.cancel();
      return this.#diffFromFiles(number);
    }
    return (await this.#check("GET", path, response)).text();
  }

  /**
   * Reconstruct a pull request's unified diff from its paginated file list when GitHub's
   * combined diff endpoint refuses the request as too large (HTTP 406).
   */
  async #diffFromFiles(number: number): Promise<string> {
    const basePath = `${this.#repo}/pulls/${number}/files`;
    const files: PullFile[] = [];
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const path = `${basePath}?per_page=${PAGE}&page=${page}`;
      const response = await this.#send("GET", path);
      if (response.status === 406 || response.status === 422) {
        throw new DiffTooLargeError(
          `GitHub GET ${path}: ${response.status} ${await response.text()}`,
        );
      }
      const batch = (await (await this.#check("GET", path, response)).json()) as PullFile[];
      files.push(...batch);
      if (batch.length < PAGE) {
        return assembleDiff(files);
      }
    }

    // GitHub caps `/pulls/{number}/files` at 3,000 files; check whether more files exist
    const pr = await this.#json<RawPull>("GET", `${this.#repo}/pulls/${number}`);
    if (typeof pr.changed_files === "number" && pr.changed_files > files.length) {
      throw new DiffTooLargeError(
        `GitHub GET ${basePath}: pull request has ${pr.changed_files} changed files, exceeding the ${MAX_FILE_PAGES * PAGE}-file API limit`,
      );
    }
    return assembleDiff(files);
  }

  async threads(number: number): Promise<Thread[]> {
    // Page through the threads; each carries its comments
    const query = await readFile(new URL("threads.graphql", QUERIES), "utf8");
    const raw: RawThread[] = [];
    let cursor: string | null = null;
    do {
      const page: ThreadPage = await this.#graphql<ThreadPage>(query, {
        owner: this.options.owner,
        repo: this.options.repo,
        number,
        cursor,
      });
      const { pageInfo, nodes } = page.repository.pullRequest.reviewThreads;
      for (const thread of nodes) {
        if (thread.comments.pageInfo.hasNextPage) {
          await this.#remainingComments(thread);
        }
      }
      raw.push(...nodes);
      cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    } while (cursor);

    // GitHub can hold several threads on one line, so later ones get a numbered key
    const seen = new Map<string, number>();
    const threads = raw
      .filter((t) => t.comments.nodes.length > 0)
      .map((t) => toThread(t, seen))
      .sort((a, b) => a.comments[0].createdAt.localeCompare(b.comments[0].createdAt));
    return threads;
  }

  // The last comment on the first page isn't necessarily the author's final word.
  async #remainingComments(thread: RawThread): Promise<void> {
    const query = await readFile(new URL("thread-comments.graphql", QUERIES), "utf8");
    let { pageInfo } = thread.comments;
    while (pageInfo.hasNextPage) {
      const { node } = await this.#graphql<{ node: Pick<RawThread, "comments"> }>(query, {
        id: thread.id,
        cursor: pageInfo.endCursor,
      });
      thread.comments.nodes.push(...node.comments.nodes);
      pageInfo = node.comments.pageInfo;
    }
  }

  async comments(number: number): Promise<Comment[]> {
    const raw = await this.#pages<RawComment>(`${this.#repo}/issues/${number}/comments`);
    return raw.map((c) => ({
      id: c.id,
      author: c.user?.login ?? "ghost",
      bot: c.user?.type === "Bot",
      body: c.body,
      createdAt: c.created_at,
    }));
  }

  async reviews(number: number): Promise<Comment[]> {
    const raw = await this.#pages<RawReview>(`${this.#repo}/pulls/${number}/reviews`);
    return raw
      .filter((r) => r.state.toUpperCase() !== "PENDING" && Boolean(r.body?.trim()))
      .map((r) => ({
        id: r.id,
        author: r.user?.login ?? "ghost",
        bot: r.user?.type === "Bot",
        body: r.body ?? "",
        createdAt: r.submitted_at ?? "",
      }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  }

  async review(
    number: number,
    review: { body: string; commit: string; comments: NewComment[] },
  ): Promise<void> {
    await this.#request("POST", `${this.#repo}/pulls/${number}/reviews`, {
      body: review.body,
      event: "COMMENT",
      commit_id: review.commit,
      comments: review.comments.map((c) => ({
        path: c.path,
        line: c.line,
        side: "RIGHT",
        body: c.body,
      })),
    });
  }

  async reply(number: number, thread: Thread, body: string): Promise<void> {
    // Replies hang off the thread's first comment
    const first = thread.comments[0].id;
    await this.#request("POST", `${this.#repo}/pulls/${number}/comments/${first}/replies`, {
      body,
    });
  }

  async resolve(thread: Thread): Promise<void> {
    const query = await readFile(new URL("resolve.graphql", QUERIES), "utf8");
    await this.#graphql(query, { thread: thread.id });
  }

  async reopen(thread: Thread): Promise<void> {
    const query = await readFile(new URL("reopen.graphql", QUERIES), "utf8");
    await this.#graphql(query, { thread: thread.id });
  }

  async comment(number: number, body: string): Promise<void> {
    await this.#request("POST", `${this.#repo}/issues/${number}/comments`, { body });
  }

  async addLabel(number: number, name: string): Promise<void> {
    await this.ensureLabel(name);
    await this.#request("POST", `${this.#repo}/issues/${number}/labels`, { labels: [name] });
  }

  async removeLabel(number: number, name: string): Promise<void> {
    // A label that's already gone is fine
    const path = `${this.#repo}/issues/${number}/labels/${encodeURIComponent(name)}`;
    const response = await this.#send("DELETE", path);
    if (response.status !== 404) {
      await this.#check("DELETE", path, response);
    }
  }

  async dispatch(workflow: string, ref: string, inputs?: Record<string, string>): Promise<void> {
    const path = `${this.#repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
    await this.#request("POST", path, inputs ? { ref, inputs } : { ref });
  }

  async setStatus(sha: string, status: CommitStatus): Promise<void> {
    await this.#request("POST", `${this.#repo}/statuses/${sha}`, {
      state: status.state,
      description: status.description.slice(0, 140),
      context: STATUS_CONTEXT,
      target_url: status.url,
    });
  }

  async failedChecks(sha: string): Promise<FailedCheck[]> {
    // Keep only the latest check run per name, so a re-run that passed hides an earlier failure
    const latest = new Map<string, RawCheckRun>();
    for (let page = 1; ; page++) {
      const batch = await this.#json<CheckRunPage>(
        "GET",
        `${this.#repo}/commits/${sha}/check-runs?per_page=${PAGE}&page=${page}`,
      );
      for (const run of batch.check_runs) {
        const prev = latest.get(run.name);
        if (!prev || run.id > prev.id) {
          latest.set(run.name, run);
        }
      }
      if (batch.check_runs.length < PAGE) {
        break;
      }
    }

    // Collect failing check runs, fetching Actions job logs where available
    const checks: FailedCheck[] = [];
    const seen = new Set<string>();
    for (const run of latest.values()) {
      const url = run.html_url || run.details_url || undefined;
      if (isOwnCheck(run.name, url)) {
        continue;
      }
      seen.add(run.name);
      if (
        run.status !== "completed" ||
        !run.conclusion ||
        !FAILED_CONCLUSIONS.has(run.conclusion)
      ) {
        continue;
      }
      const summary =
        [run.output?.title, run.output?.summary].filter(Boolean).join("\n\n") || undefined;
      const isActions =
        run.app?.slug === "github-actions" ||
        (run.details_url?.includes("/actions/runs/") ?? false);
      const output =
        (isActions ? await this.#jobLog(run.id) : undefined) ?? (run.output?.text || undefined);
      checks.push({ name: run.name, summary, output, url });
    }

    // Add failing commit statuses that aren't already represented as check runs
    const combined = await this.#json<RawCombinedStatus>(
      "GET",
      `${this.#repo}/commits/${sha}/status`,
    );
    for (const item of combined.statuses) {
      if (isOwnCheck(item.context, item.target_url ?? undefined) || seen.has(item.context)) {
        continue;
      }
      if (item.state === "failure" || item.state === "error") {
        checks.push({
          name: item.context,
          summary: item.description || undefined,
          url: item.target_url || undefined,
        });
      }
    }
    return checks;
  }

  /** Fetch the tail of a GitHub Actions job log, returning undefined when unavailable. */
  async #jobLog(jobId: number): Promise<string | undefined> {
    try {
      const response = await this.#send("GET", `${this.#repo}/actions/jobs/${jobId}/logs`);
      if (!response.ok) {
        return undefined;
      }
      const text = stripAnsi(await response.text()).trim();
      if (!text) {
        return undefined;
      }
      return text.length > LOG_TAIL ? `…\n${text.slice(-LOG_TAIL)}` : text;
    } catch {
      return undefined;
    }
  }

  /** Create a repository label unless it exists. */
  async ensureLabel(name: string): Promise<void> {
    if (this.#labels.has(name)) {
      return;
    }
    const path = `${this.#repo}/labels/${encodeURIComponent(name)}`;
    const response = await this.#send("GET", path);
    if (response.status === 404) {
      await this.#request("POST", `${this.#repo}/labels`, { name, color: "c5def5" });
    } else {
      await this.#check("GET", path, response);
    }
    this.#labels.add(name);
  }

  get #repo(): string {
    return `/repos/${this.options.owner}/${this.options.repo}`;
  }

  /** Fetch every page of a list endpoint. */
  async #pages<T>(path: string): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.#json<T[]>(
        "GET",
        `${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`,
      );
      all.push(...batch);
      if (batch.length < PAGE) {
        return all;
      }
    }
  }

  async #json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.#request(method, path, body)).json() as Promise<T>;
  }

  /** Run a GraphQL query, throwing on its errors as well as on HTTP failures. */
  async #graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const response = await this.#fetch(this.options.graphql, {
      method: "POST",
      headers: this.#headers("application/json", true),
      body: JSON.stringify({ query, variables }),
    });
    const result = (await (await this.#check("POST", "graphql", response)).json()) as {
      data?: T;
      errors?: { message: string }[];
    };
    if (result.errors?.length || !result.data) {
      const messages = (result.errors ?? []).map((e) => e.message).join("; ");
      throw new Error(`GitHub graphql: ${messages || "no data"}`);
    }
    return result.data;
  }

  /** Call the REST API, throwing with the server's message on failure. */
  async #request(method: string, path: string, body?: unknown): Promise<Response> {
    return this.#check(method, path, await this.#send(method, path, { body }));
  }

  async #send(
    method: string,
    path: string,
    { body, accept }: { body?: unknown; accept?: string } = {},
  ): Promise<Response> {
    return this.#fetch(`${this.options.api}${path}`, {
      method,
      headers: this.#headers(accept ?? "application/vnd.github+json", body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  #headers(accept: string, json: boolean): Record<string, string> {
    return {
      Authorization: `Bearer ${this.options.token}`,
      Accept: accept,
      "User-Agent": "autoreview",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(json ? { "Content-Type": "application/json" } : {}),
    };
  }

  async #check(method: string, path: string, response: Response): Promise<Response> {
    if (!response.ok) {
      throw new Error(`GitHub ${method} ${path}: ${response.status} ${await response.text()}`);
    }
    return response;
  }
}

/** Whether a check run or commit status belongs to autoreview itself. */
function isOwnCheck(name: string, url: string | undefined): boolean {
  if (name === STATUS_CONTEXT || name.toLowerCase() === "autoreview") {
    return true;
  }
  const runId = process.env.GITHUB_RUN_ID;
  return Boolean(runId && url?.includes(`/actions/runs/${runId}/`));
}

/** Remove ANSI terminal escape sequences from CI logs. */
function stripAnsi(text: string): string {
  // oxlint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

/** A GraphQL thread as the forge's thread. Outdated threads keep their original line. */
function toThread(raw: RawThread, seen: Map<string, number>): Thread {
  const side = raw.diffSide === "LEFT" ? "old" : "new";
  const line = raw.line ?? raw.originalLine ?? 0;

  // Number repeats of a key so each thread's key stays unique
  const base = threadKey(raw.path, line, side);
  const count = (seen.get(base) ?? 0) + 1;
  seen.set(base, count);
  return {
    id: raw.id,
    key: count === 1 ? base : `${base}#${count}`,
    path: raw.path,
    line,
    side,
    resolved: raw.isResolved,
    resolvedBy: raw.resolvedBy?.login,
    comments: raw.comments.nodes.map((c) => ({
      id: positiveId(Number(c.fullDatabaseId)),
      author: c.author?.login ?? "ghost",
      bot: c.author?.__typename === "Bot" || (c.author?.login.endsWith("[bot]") ?? false),
      body: c.body,
      createdAt: c.createdAt,
    })),
  };
}
