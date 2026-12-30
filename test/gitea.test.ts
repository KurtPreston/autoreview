import assert from "node:assert/strict";
import { test } from "node:test";
import { Gitea } from "../src/gitea.ts";

/** A recorded request, and a stub server answering by method and path. */
interface Call {
  method: string;
  path: string;
  body: unknown;
}
type Routes = Record<string, unknown>;

function stub(routes: Routes): { forge: Gitea; calls: Call[] } {
  const calls: Call[] = [];

  // Answer each request from the route table, keyed "METHOD /path"
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v1", "");
    const method = init?.method ?? "GET";
    calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const key = `${method} ${path}`;
    if (!(key in routes)) {
      return new Response("not found", { status: 404 });
    }
    const value = routes[key];
    if (value instanceof Response) {
      return value;
    }
    return new Response(typeof value === "string" ? value : JSON.stringify(value ?? {}), {
      status: 200,
    });
  };
  const forge = new Gitea({
    url: "https://g.example",
    owner: "o",
    repo: "r",
    token: "t",
    fetch: fake as typeof fetch,
  });
  return { forge, calls };
}

const user = (login: string) => ({ login });

test("only an open same-repository head matching the base blocks a stack", async () => {
  const parent = { state: "open", head: { ref: "release", repo_id: 1 }, base: { repo_id: 1 } };
  const { forge } = stub({
    "GET /repos/o/r/pulls/7": {
      ...parent,
      number: 7,
      title: "Child",
      user: user("kurt"),
      head: { ref: "child", repo_id: 1 },
      base: { ref: "release", repo_id: 1 },
    },
    "GET /repos/o/r/pulls": [
      { ...parent, number: 1, state: "closed" },
      { ...parent, number: 2, head: { ref: "release", repo_id: 2 } },
      { ...parent, number: 3, head: { ref: "other", repo_id: 1 } },
      { ...parent, number: 4 },
    ],
  });
  assert.equal(await forge.stackParent(await forge.pullRequest(7)), 4);
});

test("a pull request is read, with WIP titles counted as drafts", async () => {
  const { forge } = stub({
    "GET /repos/o/r/pulls/7": {
      number: 7,
      title: "WIP: Grow ferns",
      body: null,
      user: user("kurt"),
      state: "open",
      labels: [{ name: "autoreview" }],
      head: { ref: "ferns", sha: "abc", label: "ferns", repo_id: 1 },
      base: { ref: "main", sha: "def", repo_id: 1 },
    },
  });
  const pr = await forge.pullRequest(7);
  assert.equal(pr.draft, true);
  assert.equal(pr.body, "");
  assert.deepEqual(pr.labels, ["autoreview"]);
  assert.equal(pr.headSha, "abc");
  assert.equal(pr.headBranch, "ferns");
});

test("a deleted head branch, or one in a fork, can't take pushes", async () => {
  const pull = (head: object) => ({
    number: 7,
    title: "Grow ferns",
    body: "",
    user: user("kurt"),
    state: "open",
    labels: [],
    head: { sha: "abc", ...head },
    base: { ref: "main", sha: "def", repo_id: 1 },
  });
  const { forge } = stub({
    "GET /repos/o/r/pulls/7": pull({ ref: "refs/pull/7/head", label: "ferns", repo_id: 1 }),
    "GET /repos/o/r/pulls/8": pull({ ref: "ferns", label: "someone:ferns", repo_id: 2 }),
  });
  const deleted = await forge.pullRequest(7);
  assert.deepEqual([deleted.headRef, deleted.headBranch], ["ferns", undefined]);
  assert.equal((await forge.pullRequest(8)).headBranch, undefined);
});

test("pullRequest resolves the live base branch tip instead of stale base.sha", async () => {
  const pull = (base: object, extra: object = {}) => ({
    number: 7,
    title: "Grow ferns",
    body: "",
    user: user("kurt"),
    state: "open",
    labels: [],
    head: { ref: "ferns", sha: "abc", label: "ferns", repo_id: 1 },
    base: { repo_id: 1, ...base },
    ...extra,
  });
  const { forge } = stub({
    "GET /repos/o/r/pulls/7": pull({ ref: "release/v1+2", sha: "stale-base" }, { mergeable: true }),
    "GET /repos/o/r/branches/release/v1%2B2": { commit: { id: "live-release" } },
    "GET /repos/o/r/pulls/8": pull({ ref: "deleted", sha: "old-base" }),
    "GET /repos/o/r/pulls/9": pull({ ref: "broken", sha: "stale-broken" }),
    "GET /repos/o/r/branches/broken": new Response("boom", { status: 500 }),
    "GET /repos/o/r/pulls/10": pull({ ref: "malformed", sha: "stale-malformed" }),
    "GET /repos/o/r/branches/malformed": { commit: {} },
  });

  const live = await forge.pullRequest(7);
  assert.equal(live.baseSha, "live-release");
  assert.equal(live.conflicting, false);

  const fallback = await forge.pullRequest(8);
  assert.equal(fallback.baseSha, "old-base");
  assert.equal(fallback.conflicting, undefined);

  await assert.rejects(() => forge.pullRequest(9), /500/);
  await assert.rejects(() => forge.pullRequest(10), /missing commit\.id/);
});

test("review comments group into threads by path and line, oldest first", async () => {
  const comment = (id: number, at: string, extra: object) => ({
    id,
    body: `c${id}`,
    user: user("bot"),
    path: "a.ts",
    position: 3,
    original_position: 0,
    resolver: null,
    created_at: at,
    ...extra,
  });
  const { forge } = stub({
    "GET /repos/o/r/pulls/7/reviews": [
      { id: 1, state: "COMMENT" },
      { id: 2, state: "COMMENT" },
      { id: 3, state: "PENDING" },
    ],
    "GET /repos/o/r/pulls/7/reviews/1/comments": [
      comment(10, "2026-01-01T00:00:00Z", { resolver: user("bot") }),
      comment(11, "2026-01-01T00:00:01Z", { path: "b.ts", position: 0, original_position: 9 }),
    ],
    "GET /repos/o/r/pulls/7/reviews/2/comments": [
      comment(12, "2026-01-01T00:00:02Z", { user: user("kurt") }),
    ],
  });
  const threads = await forge.threads(7);

  // Two threads: a.ts line 3 (resolved, with a reply), and b.ts old line 9
  assert.deepEqual(
    threads.map((t) => [t.id, t.key, t.resolved, t.comments.map((c) => c.id)]),
    [
      ["10", "a.ts:+3", true, [10, 12]],
      ["11", "b.ts:-9", false, [11]],
    ],
  );
  assert.equal(threads[1].side, "old");
  assert.equal(threads[0].resolvedBy, "bot");
});

test("submitted review bodies are read oldest first, skipping pending and empty reviews", async () => {
  const { forge } = stub({
    "GET /repos/o/r/pulls/7/reviews": [
      {
        id: 1,
        state: "PENDING",
        body: "Draft note",
        user: user("kurt"),
        submitted_at: "2026-01-01T00:00:01Z",
      },
      {
        id: 2,
        state: "APPROVED",
        body: "",
        user: user("kurt"),
        submitted_at: "2026-01-01T00:00:02Z",
      },
      {
        id: 3,
        state: "REQUEST_CHANGES",
        body: "Keep the existing API.",
        user: user("owner"),
        submitted_at: "2026-01-01T00:00:04Z",
      },
      {
        id: 4,
        state: "COMMENT",
        body: "Earlier note",
        user: null,
        submitted_at: "2026-01-01T00:00:03Z",
      },
    ],
  });
  assert.deepEqual(await forge.reviews(7), [
    {
      id: 4,
      author: "ghost",
      body: "Earlier note",
      createdAt: "2026-01-01T00:00:03Z",
    },
    {
      id: 3,
      author: "owner",
      body: "Keep the existing API.",
      createdAt: "2026-01-01T00:00:04Z",
    },
  ]);
});

test("writes go to the right endpoints with the right bodies", async () => {
  const { forge, calls } = stub({
    "POST /repos/o/r/pulls/7/reviews": {},
    "POST /repos/o/r/pulls/7/comments/10/replies": {},
    "POST /repos/o/r/pulls/comments/10/resolve": {},
    "GET /repos/o/r/labels": [{ id: 5, name: "needs-author" }],
    "POST /repos/o/r/issues/7/labels": [],
    "DELETE /repos/o/r/issues/7/labels/5": "",
  });
  const thread = {
    id: "10",
    key: "a.ts:+3",
    path: "a.ts",
    line: 3,
    side: "new" as const,
    resolved: false,
    comments: [],
  };
  const opened = { ...thread, comments: [{ id: 10, author: "bot", body: "", createdAt: "" }] };

  // Post a review, reply, resolve, and add and remove a label
  await forge.review(7, {
    body: "summary",
    commit: "abc",
    comments: [{ path: "a.ts", line: 3, body: "hm" }],
  });
  await forge.reply(7, opened, "fixed");
  await forge.resolve(opened);
  await forge.addLabel(7, "needs-author");
  await forge.removeLabel(7, "needs-author");
  assert.deepEqual(calls[0].body, {
    body: "summary",
    event: "COMMENT",
    commit_id: "abc",
    comments: [{ path: "a.ts", new_position: 3, body: "hm" }],
  });
  assert.deepEqual(calls[1].body, { body: "fixed" });
  assert.deepEqual(calls[4].body, { labels: [5] });
  assert.equal(calls.filter((c) => c.path === "/repos/o/r/labels").length, 1);
});

test("errors carry the server's message", async () => {
  const { forge } = stub({});
  await assert.rejects(forge.login(), /Gitea GET \/user: 404 not found/);
});

test("a workflow is started on a branch through the dispatch API", async () => {
  const { forge, calls } = stub({ "POST /repos/o/r/actions/workflows/checks.yml/dispatches": "" });
  await forge.dispatch("checks.yml", "ferns");
  assert.deepEqual(calls[0].body, { ref: "ferns" });
  await forge.dispatch("checks.yml", "main", { pr: "7", reason: "conflict" });
  assert.deepEqual(calls[1].body, { ref: "main", inputs: { pr: "7", reason: "conflict" } });
});

test("openPullRequests filters to open PRs targeting the base branch with live base tip", async () => {
  const { forge, calls } = stub({
    "GET /repos/o/r/pulls": [
      {
        number: 7,
        title: "Targets main",
        body: "",
        user: { login: "alice" },
        draft: false,
        state: "open",
        labels: [{ name: "autofix" }],
        head: { ref: "feat", label: "o:feat", sha: "head7", repo_id: 1 },
        base: { ref: "main", sha: "stale", repo_id: 1 },
      },
      {
        number: 8,
        title: "Targets other branch",
        body: "",
        user: { login: "bob" },
        draft: false,
        state: "open",
        labels: [{ name: "autofix" }],
        head: { ref: "other", label: "o:other", sha: "head8", repo_id: 1 },
        base: { ref: "release", sha: "rel", repo_id: 1 },
      },
    ],
    "GET /repos/o/r/branches/main": { commit: { id: "live-main" } },
  });
  const pulls = await forge.openPullRequests("main");
  assert.deepEqual(
    pulls.map((p) => ({ number: p.number, baseRef: p.baseRef, baseSha: p.baseSha })),
    [{ number: 7, baseRef: "main", baseSha: "live-main" }],
  );
  assert.equal(calls.filter((c) => c.path === "/repos/o/r/branches/main").length, 1);
});

test("a commit status is set under autoreview's context, its description cut to fit", async () => {
  const { forge, calls } = stub({ "POST /repos/o/r/statuses/abc": "{}" });
  await forge.setStatus("abc", { state: "pending", description: "x".repeat(200), url: "u" });
  assert.deepEqual(calls[0].body, {
    state: "pending",
    description: "x".repeat(140),
    context: "autoreview/deliberation",
    target_url: "u",
  });
});

test("failedChecks returns failing and errored commit statuses, skipping autoreview", async () => {
  const { forge } = stub({
    "GET /repos/o/r/commits/abc/status": {
      statuses: [
        { context: "autoreview/deliberation", status: "error", description: "err", target_url: "" },
        {
          context: "autoreview/deliberation",
          status: "failure",
          description: "red",
          target_url: "",
        },
        { context: "checks/test", status: "failure", description: "2 failed", target_url: "u1" },
        { context: "checks/lint", status: "error", description: "crashed", target_url: "" },
        { context: "checks/build", status: "success", description: "ok", target_url: "" },
      ],
    },
    "GET /repos/o/r/commits/empty/status": { statuses: null },
  });

  assert.deepEqual(await forge.failedChecks("abc"), [
    { name: "checks/test", summary: "2 failed", url: "u1" },
    { name: "checks/lint", summary: "crashed", url: undefined },
  ]);
  assert.deepEqual(await forge.failedChecks("empty"), []);
});

test("failedChecks returns latest failing Actions jobs with stripped logs and deduplicates statuses", async () => {
  const { forge } = stub({
    "GET /repos/o/r/actions/runs": {
      // API run IDs differ from the run numbers in their URLs
      workflow_runs: [
        // Earlier failure superseded by a passing rerun on the same workflow path
        {
          id: 101,
          path: ".gitea/workflows/lint.yml@refs/pull/7/head",
          status: "completed",
          conclusion: "failure",
          html_url: "https://g.example/o/r/actions/runs/1",
        },
        {
          id: 102,
          path: ".gitea/workflows/lint.yml@refs/pull/7/head",
          status: "completed",
          conclusion: "success",
          html_url: "https://g.example/o/r/actions/runs/2",
        },
        // Latest run failed
        {
          id: 103,
          path: ".gitea/workflows/checks.yml@refs/pull/7/head",
          status: "completed",
          conclusion: "failure",
          html_url: "https://g.example/o/r/actions/runs/3",
        },
        // Autoreview's own workflow is excluded
        {
          id: 104,
          path: ".gitea/workflows/autoreview.yml@refs/pull/7/head",
          status: "completed",
          conclusion: "failure",
          html_url: "https://g.example/o/r/actions/runs/4",
        },
      ],
    },
    "GET /repos/o/r/actions/runs/103/jobs": {
      jobs: [
        { id: 30, name: "unit", status: "completed", conclusion: "success" },
        {
          id: 31,
          name: "integration",
          status: "completed",
          conclusion: "failure",
          html_url: "https://g.example/o/r/actions/runs/3/jobs/1",
        },
        {
          id: 32,
          name: "e2e",
          status: "completed",
          conclusion: "timed_out",
        },
      ],
    },
    "GET /repos/o/r/actions/jobs/31/logs":
      "\u001b[31mFAIL\u001b[0m spec/a.test.ts: expected 4, got 2",
    "GET /repos/o/r/commits/abc/status": {
      statuses: [
        // Covered by Actions run 3 (different context format than job name)
        {
          context: "Checks / integration (pull_request)",
          status: "failure",
          description: "failed",
          target_url: "https://g.example/o/r/actions/runs/3/jobs/1",
        },
        // Covered by the superseded lint run and by autoreview's own run, with relative URLs
        {
          context: "Lint / lint (pull_request)",
          status: "failure",
          description: "failed",
          target_url: "/o/r/actions/runs/1/jobs/0",
        },
        {
          context: "Autoreview / review (pull_request)",
          status: "failure",
          description: "failed",
          target_url: "/o/r/actions/runs/4/jobs/0",
        },
        // Run 30 is NOT run 3 (prefix must not falsely match)
        {
          context: "external/deploy",
          status: "failure",
          description: "deploy broke",
          target_url: "https://g.example/o/r/actions/runs/30/jobs/0",
        },
        // Shares a name with job "unit" in run 3 but isn't an inspected Actions run
        {
          context: "unit",
          status: "failure",
          description: "external unit failed",
          target_url: "https://ci.example/build/7",
        },
      ],
    },
  });

  assert.deepEqual(await forge.failedChecks("abc"), [
    {
      name: "integration",
      output: "FAIL spec/a.test.ts: expected 4, got 2",
      url: "https://g.example/o/r/actions/runs/3/jobs/1",
    },
    {
      name: "e2e",
      output: undefined,
      url: "https://g.example/o/r/actions/runs/3",
    },
    {
      name: "external/deploy",
      summary: "deploy broke",
      url: "https://g.example/o/r/actions/runs/30/jobs/0",
    },
    { name: "unit", summary: "external unit failed", url: "https://ci.example/build/7" },
  ]);
});
