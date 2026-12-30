import type {
  Comment,
  CommitStatus,
  FailedCheck,
  Forge,
  NewComment,
  PullRequest,
  Thread,
} from "./forge.ts";
import { encodeRefPath, STATUS_CONTEXT, threadKey } from "./forge.ts";

/** Where a repository lives on a Gitea server, and who is asking. */
export interface GiteaOptions {
  /** Server root, such as `https://gitea.example`. */
  url: string;
  owner: string;
  repo: string;
  token: string;
  /** Injected for tests. */
  fetch?: typeof fetch;
}

/** The fields of Gitea's JSON responses we read. */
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
  labels: { name: string }[] | null;
  head: { ref: string; sha: string; label: string; repo_id: number };
  base: { ref: string; sha: string; repo_id: number };
  mergeable?: boolean;
}
interface RawReview {
  id: number;
  state: string;
  body?: string | null;
  user?: User | null;
  submitted_at?: string | null;
}
interface RawReviewComment {
  id: number;
  body: string;
  user: User;
  path: string;
  position: number;
  original_position: number;
  resolver: User | null;
  created_at: string;
}
interface RawComment {
  id: number;
  body: string;
  user: User;
  created_at: string;
}
interface RawLabel {
  id: number;
  name: string;
}
interface RawCombinedStatus {
  statuses:
    | {
        context: string;
        status: string;
        description: string;
        target_url: string;
      }[]
    | null;
}
interface RawWorkflowRun {
  id: number;
  path?: string;
  display_title?: string;
  status: string;
  conclusion?: string;
  html_url?: string;
}
interface WorkflowRunPage {
  workflow_runs: RawWorkflowRun[] | null;
}
interface RawWorkflowJob {
  id: number;
  name: string;
  status: string;
  conclusion?: string;
  html_url?: string;
}
interface WorkflowJobPage {
  jobs: RawWorkflowJob[] | null;
}

const PAGE = 50;
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "action_required"]);
/** Maximum tail characters kept from a Gitea Actions job log. */
const LOG_TAIL = 12_000;

export class Gitea implements Forge {
  readonly options: GiteaOptions;
  readonly #fetch: typeof fetch;
  #labels: Map<string, number> | undefined;

  constructor(options: GiteaOptions) {
    this.options = options;
    this.#fetch = options.fetch ?? fetch;
  }

  async login(): Promise<string> {
    return (await this.#json<User>("GET", "/user")).login;
  }

  async pullRequest(number: number): Promise<PullRequest> {
    const raw = await this.#json<RawPull>("GET", `${this.#repo}/pulls/${number}`);

    // Resolve the live tip of base.ref when present, since stored base.sha can lag behind it.
    const baseSha = (await this.#branchSha(raw.base.ref)) ?? raw.base.sha;
    return this.#toPullRequest(raw, baseSha);
  }

  async openPullRequests(base: string): Promise<PullRequest[]> {
    const pulls = (await this.#pages<RawPull>(`${this.#repo}/pulls`)).filter(
      (pull) => pull.state === "open" && pull.base.ref === base,
    );
    const baseSha = pulls.length > 0 ? await this.#branchSha(base) : undefined;
    return pulls.map((raw) => this.#toPullRequest(raw, baseSha ?? raw.base.sha));
  }

  /** Convert a Gitea REST pull request payload into the forge's PullRequest shape. */
  #toPullRequest(raw: RawPull, baseSha: string): PullRequest {
    // Gitea reports mergeable: false while checking as well as on conflict, so only true is definitive.
    const conflicting = raw.mergeable === true ? false : undefined;

    // Gitea also treats a "WIP:" title prefix as a draft
    // A deleted head branch is reported by its pull ref
    const deleted = raw.head.ref.startsWith("refs/");
    const draft = raw.draft === true || /^\s*(\[wip\]|wip:)/i.test(raw.title);
    return {
      number: raw.number,
      title: raw.title,
      body: raw.body ?? "",
      author: raw.user.login,
      draft,
      state: raw.state,
      labels: (raw.labels ?? []).map((label) => label.name),
      headRef: deleted ? raw.head.label.replace(/^.*:/, "") : raw.head.ref,
      headBranch: deleted || raw.head.repo_id !== raw.base.repo_id ? undefined : raw.head.ref,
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
      commit?: { id?: unknown };
    };
    const sha = typeof branch?.commit?.id === "string" ? branch.commit.id.trim() : "";
    if (!sha) {
      throw new Error(`GET ${path}: branch response missing commit.id`);
    }
    return sha;
  }

  /** The open pull request whose head is this commit, if any. */
  async openPullRequestAt(sha: string): Promise<number | undefined> {
    const pulls = await this.#pages<RawPull>(`${this.#repo}/pulls`);
    return pulls.find((pull) => pull.head.sha === sha)?.number;
  }

  async stackParent(pr: PullRequest): Promise<number | undefined> {
    const pulls = await this.#pages<RawPull>(`${this.#repo}/pulls`);
    return pulls.find(
      (p) =>
        p.number !== pr.number &&
        p.state === "open" &&
        p.head.ref === pr.baseRef &&
        p.head.repo_id === p.base.repo_id,
    )?.number;
  }

  async diff(number: number): Promise<string> {
    const response = await this.#request("GET", `${this.#repo}/pulls/${number}.diff`);
    return response.text();
  }

  async threads(number: number): Promise<Thread[]> {
    // Collect every submitted review's inline comments
    const reviews = await this.#pages<RawReview>(`${this.#repo}/pulls/${number}/reviews`);
    const comments: RawReviewComment[] = [];
    for (const review of reviews.filter((r) => r.state !== "PENDING")) {
      comments.push(
        ...(await this.#json<RawReviewComment[]>(
          "GET",
          `${this.#repo}/pulls/${number}/reviews/${review.id}/comments`,
        )),
      );
    }
    comments.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);

    // Group them into conversations the way Gitea does: by path and line
    const threads = new Map<string, Thread>();
    for (const raw of comments) {
      const side = raw.position > 0 ? "new" : "old";
      const line = side === "new" ? raw.position : raw.original_position;
      const key = threadKey(raw.path, line, side);
      let thread = threads.get(key);
      if (!thread) {
        // A conversation's resolution is recorded on its first comment
        thread = {
          id: String(raw.id),
          key,
          path: raw.path,
          line,
          side,
          resolved: raw.resolver !== null,
          resolvedBy: raw.resolver?.login,
          comments: [],
        };
        threads.set(key, thread);
      }
      thread.comments.push({
        id: raw.id,
        author: raw.user.login,
        body: raw.body,
        createdAt: raw.created_at,
      });
    }
    return [...threads.values()];
  }

  async comments(number: number): Promise<Comment[]> {
    const raw = await this.#pages<RawComment>(`${this.#repo}/issues/${number}/comments`);
    return raw.map((c) => ({
      id: c.id,
      author: c.user.login,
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
      comments: review.comments.map((c) => ({ path: c.path, new_position: c.line, body: c.body })),
    });
  }

  async reply(number: number, thread: Thread, body: string): Promise<void> {
    await this.#request("POST", `${this.#repo}/pulls/${number}/comments/${thread.id}/replies`, {
      body,
    });
  }

  async resolve(thread: Thread): Promise<void> {
    await this.#request("POST", `${this.#repo}/pulls/comments/${thread.id}/resolve`);
  }

  async reopen(thread: Thread): Promise<void> {
    await this.#request("POST", `${this.#repo}/pulls/comments/${thread.id}/unresolve`);
  }

  async comment(number: number, body: string): Promise<void> {
    await this.#request("POST", `${this.#repo}/issues/${number}/comments`, { body });
  }

  async addLabel(number: number, name: string): Promise<void> {
    await this.#request("POST", `${this.#repo}/issues/${number}/labels`, {
      labels: [await this.#labelId(name)],
    });
  }

  async removeLabel(number: number, name: string): Promise<void> {
    await this.#request(
      "DELETE",
      `${this.#repo}/issues/${number}/labels/${await this.#labelId(name)}`,
    );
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
    // Collect failing Actions jobs and their logs, falling back gracefully on older Gitea servers
    const { checks, coveredRuns } = await this.#failedActionsJobs(sha);

    // Add failing commit statuses that aren't already represented by an Actions run
    const combined = await this.#json<RawCombinedStatus>(
      "GET",
      `${this.#repo}/commits/${sha}/status`,
    );
    for (const item of combined.statuses ?? []) {
      const url = item.target_url || undefined;
      const runUrl = actionsRunUrl(url, this.options.url);
      if (
        isOwnCheck(item.context, url, this.options.url) ||
        (runUrl !== undefined && coveredRuns.has(runUrl))
      ) {
        continue;
      }
      if (item.status === "failure" || item.status === "error") {
        checks.push({
          name: item.context,
          summary: item.description || undefined,
          url,
        });
      }
    }
    return checks;
  }

  /** Failing Gitea Actions jobs for a commit, keeping only the latest run per workflow. */
  async #failedActionsJobs(
    sha: string,
  ): Promise<{ checks: FailedCheck[]; coveredRuns: Set<string> }> {
    const checks: FailedCheck[] = [];
    // Run URLs use the repository's run number, not the API's run ID, so match statuses by URL
    const coveredRuns = new Set<string>();

    // List workflow runs for the commit; older Gitea versions return 404 here
    const latest = new Map<string, RawWorkflowRun>();
    for (let page = 1; ; page++) {
      const response = await this.#send(
        "GET",
        `${this.#repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&page=${page}&limit=${PAGE}`,
      );
      if (response.status === 404) {
        return { checks, coveredRuns };
      }
      await this.#check("GET", `${this.#repo}/actions/runs`, response);
      const batch = ((await response.json()) as WorkflowRunPage).workflow_runs ?? [];
      for (const run of batch) {
        const runUrl = actionsRunUrl(run.html_url, this.options.url);
        if (runUrl !== undefined) {
          coveredRuns.add(runUrl);
        }
        if (isOwnRun(run)) {
          continue;
        }
        const key = run.path || String(run.id);
        const prev = latest.get(key);
        if (!prev || run.id > prev.id) {
          latest.set(key, run);
        }
      }
      if (batch.length < PAGE) {
        break;
      }
    }

    // Fetch jobs and logs for each latest workflow run that failed
    for (const run of latest.values()) {
      if (!isFailed(run.status, run.conclusion)) {
        continue;
      }
      const jobs = await this.#runJobs(run.id);
      for (const job of jobs) {
        if (isOwnCheck(job.name, job.html_url, this.options.url)) {
          continue;
        }
        if (!isFailed(job.status, job.conclusion)) {
          continue;
        }
        const output = await this.#jobLog(job.id);
        checks.push({ name: job.name, output, url: job.html_url || run.html_url || undefined });
      }
    }
    return { checks, coveredRuns };
  }

  /** Fetch every page of jobs for one workflow run. */
  async #runJobs(runId: number): Promise<RawWorkflowJob[]> {
    const all: RawWorkflowJob[] = [];
    for (let page = 1; ; page++) {
      const batch =
        (
          await this.#json<WorkflowJobPage>(
            "GET",
            `${this.#repo}/actions/runs/${runId}/jobs?page=${page}&limit=${PAGE}`,
          )
        ).jobs ?? [];
      all.push(...batch);
      if (batch.length < PAGE) {
        return all;
      }
    }
  }

  /** Fetch the tail of a Gitea Actions job log, returning undefined when unavailable. */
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

  /** Create a repository label unless it exists. Used when enabling a repository. */
  async ensureLabel(name: string): Promise<void> {
    await this.#labelId(name);
  }

  /** Whether a user exists on the server. */
  async userExists(login: string): Promise<boolean> {
    const response = await this.#fetch(`${this.options.url}/api/v1/users/${login}`, {
      headers: { Authorization: `token ${this.options.token}` },
    });
    return response.ok;
  }

  /** Give a user write access to the repository, without an invitation to accept. */
  async addCollaborator(login: string): Promise<void> {
    await this.#request("PUT", `${this.#repo}/collaborators/${login}`, { permission: "write" });
  }

  /** Store an Actions secret on the token's own account, readable by all its repositories. */
  async setUserSecret(name: string, value: string): Promise<void> {
    await this.#request("PUT", `/user/actions/secrets/${name}`, { data: value });
  }

  get #repo(): string {
    return `/repos/${this.options.owner}/${this.options.repo}`;
  }

  /** Look up a repository label's id by name, creating the label if it's missing. */
  async #labelId(name: string): Promise<number> {
    this.#labels ??= new Map(
      (await this.#pages<RawLabel>(`${this.#repo}/labels`)).map((label) => [label.name, label.id]),
    );
    let id = this.#labels.get(name);
    if (id === undefined) {
      id = (await this.#json<RawLabel>("POST", `${this.#repo}/labels`, { name, color: "#c5def5" }))
        .id;
      this.#labels.set(name, id);
    }
    return id;
  }

  /** Fetch every page of a list endpoint. */
  async #pages<T>(path: string): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.#json<T[]>("GET", `${path}?page=${page}&limit=${PAGE}`);
      all.push(...batch);
      if (batch.length < PAGE) {
        return all;
      }
    }
  }

  async #json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.#request(method, path, body)).json() as Promise<T>;
  }

  /** Call the API, throwing with the server's message on failure. */
  async #request(method: string, path: string, body?: unknown): Promise<Response> {
    return this.#check(method, path, await this.#send(method, path, body));
  }

  async #send(method: string, path: string, body?: unknown): Promise<Response> {
    return this.#fetch(`${this.options.url}/api/v1${path}`, {
      method,
      headers: {
        Authorization: `token ${this.options.token}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async #check(method: string, path: string, response: Response): Promise<Response> {
    if (!response.ok) {
      throw new Error(`Gitea ${method} ${path}: ${response.status} ${await response.text()}`);
    }
    return response;
  }
}

/** Whether a workflow run or job finished in a failed state. */
function isFailed(status: string, conclusion: string | undefined): boolean {
  if (conclusion) {
    return status === "completed" && FAILED_CONCLUSIONS.has(conclusion);
  }
  return FAILED_CONCLUSIONS.has(status);
}

/** Whether a workflow run belongs to autoreview itself. */
function isOwnRun(run: RawWorkflowRun): boolean {
  const runId = process.env.GITHUB_RUN_ID;
  if (runId && String(run.id) === runId) {
    return true;
  }
  return Boolean(run.path && /(^|\/)autoreview\.ya?ml(@|$)/i.test(run.path));
}

/** Whether a job or commit status belongs to autoreview itself. */
function isOwnCheck(name: string, url: string | undefined, server: string): boolean {
  if (name === STATUS_CONTEXT || name.toLowerCase() === "autoreview") {
    return true;
  }
  // Gitea Actions URLs carry the run number, while GITHUB_RUN_ID is the API's run ID
  const runNumber = process.env.GITHUB_RUN_NUMBER;
  return Boolean(runNumber && actionsRunUrl(url, server)?.endsWith(`/actions/runs/${runNumber}`));
}

/**
 * The absolute URL of the Gitea Actions run a URL points to, without any job or query suffix.
 * Relative URLs, which Gitea writes in commit statuses, are resolved against the server.
 */
function actionsRunUrl(url: string | undefined, server: string): string | undefined {
  if (!url) {
    return undefined;
  }
  let absolute: string;
  try {
    absolute = new URL(url, server).href;
  } catch {
    return undefined;
  }
  const match = /^(.*\/actions\/runs\/\d+)(?:[/?#]|$)/.exec(absolute);
  return match ? match[1] : undefined;
}

/** Remove ANSI terminal escape sequences from CI logs. */
function stripAnsi(text: string): string {
  // oxlint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}
