import assert from "node:assert/strict";
import { test } from "node:test";
import { diffStats } from "../src/diff.ts";
import { DiffTooLargeError } from "../src/forge.ts";
import { changedFiles, diffLines } from "../src/git.ts";
import { ACTIONS_BOT, GitHub } from "../src/github.ts";

/** A recorded request, and a stub server answering by method and path. */
interface Call {
  method: string;
  path: string;
  accept: string;
  body: Record<string, unknown> | undefined;
}
type Answer = unknown | ((call: Call) => unknown);
/** A route's value, or a `Response` to send as is. */
type Routes = Record<string, Answer>;

const API = "https://api.example";

function stub(routes: Routes): { forge: GitHub; calls: Call[] } {
  const calls: Call[] = [];

  // Answer each request from the route table, keyed "METHOD /path"; GraphQL is "POST graphql"
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname === "/graphql" ? "graphql" : url.pathname + url.search;
    const method = init?.method ?? "GET";
    const headers = init?.headers as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const call = { method, path, accept: headers.Accept, body };
    calls.push(call);
    const key = `${method} ${path}`;
    if (!(key in routes)) {
      return new Response("not found", { status: 404 });
    }
    const route = routes[key];
    const value = typeof route === "function" ? route(call) : route;
    if (value instanceof Response) {
      return value;
    }
    return new Response(typeof value === "string" ? value : JSON.stringify(value ?? {}));
  };
  const forge = new GitHub({
    api: API,
    graphql: `${API}/graphql`,
    owner: "o",
    repo: "r",
    token: "t",
    fetch: fake as typeof fetch,
  });
  return { forge, calls };
}

const pull = (head: object) => ({
  number: 7,
  title: "Grow ferns",
  body: null,
  user: { login: "kurt" },
  draft: false,
  state: "open",
  labels: [{ name: "autoreview" }],
  head: { ref: "ferns", sha: "abc", ...head },
  base: { ref: "main", sha: "def", repo: { full_name: "o/r" } },
});

test("stack lookup scopes the exact base branch to this repository", async () => {
  const ref = "feature/a+b";
  const { forge } = stub({
    "GET /repos/o/r/pulls/7": { ...pull({}), base: { ref, repo: { full_name: "o/r" } } },
    "GET /repos/o/r/pulls?state=open&head=o%3Afeature%2Fa%2Bb&per_page=100&page=1": [
      { ...pull({ ref, repo: { full_name: "fork/r" } }), number: 3 },
      { ...pull({ ref, repo: { full_name: "o/r" } }), number: 4 },
    ],
  });
  assert.equal(await forge.stackParent(await forge.pullRequest(7)), 4);
});

test("a pull request is read; heads from forks or deleted repositories can't take fixes", async () => {
  const { forge } = stub({
    "GET /repos/o/r/pulls/7": pull({ repo: { full_name: "o/r" } }),
    "GET /repos/o/r/pulls/8": pull({ repo: { full_name: "someone/r" } }),
    "GET /repos/o/r/pulls/9": pull({ repo: null }),
  });
  const pr = await forge.pullRequest(7);
  assert.equal(pr.body, "");
  assert.deepEqual(pr.labels, ["autoreview"]);
  assert.deepEqual([pr.headRef, pr.headBranch, pr.headSha], ["ferns", "ferns", "abc"]);
  assert.equal((await forge.pullRequest(8)).headBranch, undefined);
  assert.equal((await forge.pullRequest(9)).headBranch, undefined);
});

test("pullRequest resolves the live base branch tip instead of stale base.sha and reads mergeability", async () => {
  const { forge } = stub({
    "GET /repos/o/r/pulls/7": {
      ...pull({ repo: { full_name: "o/r" } }),
      base: { ref: "main", sha: "stale-base", repo: { full_name: "o/r" } },
      mergeable: false,
      mergeable_state: "dirty",
    },
    "GET /repos/o/r/branches/main": { commit: { sha: "live-main" } },
    "GET /repos/o/r/pulls/8": {
      ...pull({ repo: { full_name: "o/r" } }),
      base: { ref: "release/v1+2", sha: "stale-release", repo: { full_name: "o/r" } },
      mergeable: true,
      mergeable_state: "clean",
    },
    "GET /repos/o/r/branches/release/v1%2B2": { commit: { sha: "live-release" } },
    "GET /repos/o/r/pulls/9": {
      ...pull({ repo: { full_name: "o/r" } }),
      base: { ref: "deleted", sha: "old-base", repo: { full_name: "o/r" } },
      mergeable: null,
      mergeable_state: "unknown",
    },
    "GET /repos/o/r/pulls/10": {
      ...pull({ repo: { full_name: "o/r" } }),
      base: { ref: "broken", sha: "stale-broken", repo: { full_name: "o/r" } },
    },
    "GET /repos/o/r/branches/broken": new Response("boom", { status: 500 }),
    "GET /repos/o/r/pulls/11": {
      ...pull({ repo: { full_name: "o/r" } }),
      base: { ref: "malformed", sha: "stale-malformed", repo: { full_name: "o/r" } },
    },
    "GET /repos/o/r/branches/malformed": { commit: { sha: "   " } },
  });

  const conflicting = await forge.pullRequest(7);
  assert.equal(conflicting.baseSha, "live-main");
  assert.equal(conflicting.conflicting, true);

  const clean = await forge.pullRequest(8);
  assert.equal(clean.baseSha, "live-release");
  assert.equal(clean.conflicting, false);

  const fallback = await forge.pullRequest(9);
  assert.equal(fallback.baseSha, "old-base");
  assert.equal(fallback.conflicting, undefined);

  await assert.rejects(() => forge.pullRequest(10), /500/);
  await assert.rejects(() => forge.pullRequest(11), /missing commit\.sha/);
});

test("the diff is asked for in diff format", async () => {
  const { forge, calls } = stub({ "GET /repos/o/r/pulls/7": "diff --git a/x b/x\n" });
  assert.equal(await forge.diff(7), "diff --git a/x b/x\n");
  assert.equal(calls[0].accept, "application/vnd.github.diff");
});

test("the workflow token, which has no user, posts as the Actions bot", async () => {
  const forbidden = stub({ "GET /user": new Response("no", { status: 403 }) });
  assert.equal(await forbidden.forge.login(), ACTIONS_BOT);
  const person = stub({ "GET /user": { login: "kurt" } });
  assert.equal(await person.forge.login(), "kurt");
});

test("threads come from GraphQL pages, oldest first, with outdated lines kept", async () => {
  // Two pages: an outdated thread, then two on one line and an empty one
  const comment = (id: number, at: string, login = "bot") => ({
    fullDatabaseId: String(id),
    body: `c${id}`,
    createdAt: at,
    author: { login },
  });
  const lastPage = { hasNextPage: false, endCursor: null };
  const thread = (id: string, extra: object) => ({
    id,
    isResolved: false,
    path: "a.ts",
    line: 3,
    originalLine: 3,
    diffSide: "RIGHT",
    ...extra,
  });
  const pages = [
    {
      pageInfo: { hasNextPage: true, endCursor: "c1" },
      nodes: [
        thread("T1", {
          line: null,
          originalLine: 9,
          isResolved: true,
          resolvedBy: { login: "kurt" },
          comments: {
            pageInfo: { hasNextPage: true, endCursor: "more" },
            nodes: [comment(10, "2026-01-01T00:00:02Z")],
          },
        }),
      ],
    },
    {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        thread("T2", {
          comments: { pageInfo: lastPage, nodes: [comment(3_000_000_011, "2026-01-01T00:00:00Z")] },
        }),
        thread("T3", {
          comments: {
            pageInfo: lastPage,
            nodes: [
              comment(12, "2026-01-01T00:00:01Z"),
              comment(13, "x", "kurt"),
              { ...comment(14, "y", "copilot"), author: { __typename: "Bot", login: "copilot" } },
              comment(15, "z", "lint[bot]"),
            ],
          },
        }),
        thread("T4", { diffSide: "LEFT", comments: { pageInfo: lastPage, nodes: [] } }),
      ],
    },
  ];
  const { forge, calls } = stub({
    "POST graphql": (call: Call) => {
      const variables = call.body?.variables as { cursor: string | null; id?: string };
      if (variables.id) {
        assert.deepEqual(variables, { id: "T1", cursor: "more" });
        const comments = {
          pageInfo: lastPage,
          nodes: [comment(16, "2026-01-01T00:00:03Z", "kurt")],
        };
        return { data: { node: { comments } } };
      }
      const page = variables.cursor === null ? pages[0] : pages[1];
      return { data: { repository: { pullRequest: { reviewThreads: page } } } };
    },
  });
  const threads = await forge.threads(7);
  assert.deepEqual(
    threads.map((t) => [t.id, t.key, t.line, t.resolved, t.comments.map((c) => c.id)]),
    [
      ["T2", "a.ts:+3", 3, false, [3_000_000_011]],
      ["T3", "a.ts:+3#2", 3, false, [12, 13, 14, 15]],
      ["T1", "a.ts:+9", 9, true, [10, 16]],
    ],
  );
  assert.equal(threads[1].comments[1].author, "kurt");
  assert.equal(threads[2].resolvedBy, "kurt");
  for (const call of calls) {
    assert.match(String(call.body?.query), /fullDatabaseId/);
  }
  assert.deepEqual(
    threads[1].comments.map((c) => c.bot),
    [false, false, true, true],
  );
  assert.deepEqual(
    calls.map((c) => (c.body?.variables as { number: number } | undefined)?.number),
    [7, undefined, 7],
  );
});

test("submitted review bodies are read oldest first, skipping pending and empty reviews", async () => {
  const { forge } = stub({
    "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1": [
      {
        id: 1,
        state: "PENDING",
        body: "Draft note",
        user: { login: "kurt", type: "User" },
        submitted_at: null,
      },
      {
        id: 2,
        state: "APPROVED",
        body: "   ",
        user: { login: "kurt", type: "User" },
        submitted_at: "2026-01-01T00:00:01Z",
      },
      {
        id: 3,
        state: "CHANGES_REQUESTED",
        body: "Keep the existing API.",
        user: { login: "owner", type: "User" },
        submitted_at: "2026-01-01T00:00:03Z",
      },
      {
        id: 4,
        state: "COMMENTED",
        body: "Automated note",
        user: { login: "lint[bot]", type: "Bot" },
        submitted_at: "2026-01-01T00:00:02Z",
      },
      {
        id: 5,
        state: "DISMISSED",
        body: "Former user note",
        user: null,
        submitted_at: "2026-01-01T00:00:04Z",
      },
    ],
  });
  assert.deepEqual(await forge.reviews(7), [
    {
      id: 4,
      author: "lint[bot]",
      bot: true,
      body: "Automated note",
      createdAt: "2026-01-01T00:00:02Z",
    },
    {
      id: 3,
      author: "owner",
      bot: false,
      body: "Keep the existing API.",
      createdAt: "2026-01-01T00:00:03Z",
    },
    {
      id: 5,
      author: "ghost",
      bot: false,
      body: "Former user note",
      createdAt: "2026-01-01T00:00:04Z",
    },
  ]);
});

test("writes go to the right endpoints with the right bodies", async () => {
  const { forge, calls } = stub({
    "POST /repos/o/r/pulls/7/reviews": {},
    "POST /repos/o/r/pulls/7/comments/10/replies": {},
    "POST graphql": { data: { resolveReviewThread: { thread: { id: "T1" } } } },
    "POST /repos/o/r/issues/7/comments": {},
    "POST /repos/o/r/labels": {},
    "POST /repos/o/r/issues/7/labels": [],
    "DELETE /repos/o/r/issues/7/labels/needs-author": "",
  });
  const thread = {
    id: "T1",
    key: "a.ts:+3",
    path: "a.ts",
    line: 3,
    side: "new" as const,
    resolved: false,
    comments: [{ id: 10, author: "bot", body: "", createdAt: "" }],
  };

  // Post a review, reply, resolve, comment, and add and remove a label
  await forge.review(7, {
    body: "summary",
    commit: "abc",
    comments: [{ path: "a.ts", line: 3, body: "hm" }],
  });
  await forge.reply(7, thread, "fixed");
  await forge.resolve(thread);
  await forge.comment(7, "done");
  await forge.addLabel(7, "needs-author");
  await forge.addLabel(7, "needs-author");
  await forge.removeLabel(7, "needs-author");
  await forge.removeLabel(7, "gone");
  assert.deepEqual(calls[0].body, {
    body: "summary",
    event: "COMMENT",
    commit_id: "abc",
    comments: [{ path: "a.ts", line: 3, side: "RIGHT", body: "hm" }],
  });
  assert.deepEqual(calls[1].body, { body: "fixed" });
  assert.deepEqual(calls[2].body?.variables, { thread: "T1" });
  assert.match(String(calls[2].body?.query), /resolveReviewThread/);

  // The missing label is created once, then added by name
  assert.equal(calls.filter((c) => c.path === "/repos/o/r/labels/needs-author").length, 1);
  assert.deepEqual(calls.find((c) => c.path === "/repos/o/r/labels")?.body, {
    name: "needs-author",
    color: "c5def5",
  });
  assert.deepEqual(calls.at(-3)?.body, { labels: ["needs-author"] });
});

test("errors carry the server's message, and GraphQL errors throw", async () => {
  const { forge } = stub({
    "POST graphql": { errors: [{ message: "Could not resolve to a PullRequest" }] },
  });
  await assert.rejects(forge.pullRequest(1), /GitHub GET \/repos\/o\/r\/pulls\/1: 404 not found/);
  await assert.rejects(forge.threads(1), /GitHub graphql: Could not resolve to a PullRequest/);
});

test("a workflow is started on a branch through the dispatch API", async () => {
  const { forge, calls } = stub({ "POST /repos/o/r/actions/workflows/checks.yml/dispatches": "" });
  await forge.dispatch("checks.yml", "ferns");
  assert.deepEqual(calls[0].body, { ref: "ferns" });
  await forge.dispatch("checks.yml", "main", { pr: "7", reason: "conflict" });
  assert.deepEqual(calls[1].body, { ref: "main", inputs: { pr: "7", reason: "conflict" } });
});

test("openPullRequests lists open PRs targeting a base and resolves the live base tip once", async () => {
  const { forge, calls } = stub({
    "GET /repos/o/r/pulls?state=open&base=main&per_page=100&page=1": [
      {
        number: 7,
        title: "Own PR",
        body: "",
        user: { login: "alice" },
        draft: false,
        state: "open",
        labels: [{ name: "autofix" }],
        head: { ref: "feat", sha: "head7", repo: { full_name: "o/r" } },
        base: { ref: "main", sha: "stale", repo: { full_name: "o/r" } },
      },
      {
        number: 8,
        title: "Fork PR",
        body: "",
        user: { login: "bob" },
        draft: false,
        state: "open",
        labels: [{ name: "autofix" }],
        head: { ref: "fork-feat", sha: "head8", repo: { full_name: "bob/r" } },
        base: { ref: "main", sha: "stale", repo: { full_name: "o/r" } },
      },
    ],
    "GET /repos/o/r/branches/main": { commit: { sha: "live-main" } },
  });
  const pulls = await forge.openPullRequests("main");
  assert.deepEqual(
    pulls.map((p) => ({ number: p.number, headBranch: p.headBranch, baseSha: p.baseSha })),
    [
      { number: 7, headBranch: "feat", baseSha: "live-main" },
      { number: 8, headBranch: undefined, baseSha: "live-main" },
    ],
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

test("failedChecks returns latest failing check runs with job logs and failing statuses, skipping autoreview", async () => {
  const { forge } = stub({
    "GET /repos/o/r/commits/abc/check-runs?per_page=100&page=1": {
      check_runs: [
        // Re-run passed: earlier failure must be ignored
        { id: 1, name: "lint", status: "completed", conclusion: "failure" },
        { id: 2, name: "lint", status: "completed", conclusion: "success" },
        // Failing Actions job with log
        {
          id: 10,
          name: "test",
          status: "completed",
          conclusion: "failure",
          html_url: "https://github.com/o/r/runs/10",
          app: { slug: "github-actions" },
          output: { title: "Tests failed", summary: "1 test failed", text: "fallback" },
        },
        // Failing non-Actions check uses output.text
        {
          id: 11,
          name: "typecheck",
          status: "completed",
          conclusion: "timed_out",
          output: { summary: "Timed out", text: "tsc hung" },
        },
        // Autoreview's own job is excluded
        { id: 12, name: "autoreview", status: "completed", conclusion: "failure" },
      ],
    },
    "GET /repos/o/r/actions/jobs/10/logs": "\u001b[31mFAIL\u001b[0m a.test.ts: expected 4, got 2",
    "GET /repos/o/r/commits/abc/status": {
      statuses: [
        { context: "autoreview/deliberation", state: "error", description: "bad", target_url: "" },
        {
          context: "autoreview/deliberation",
          state: "failure",
          description: "red",
          target_url: "",
        },
        { context: "test", state: "failure", description: "dup", target_url: "" },
        {
          context: "ci/build",
          state: "failure",
          description: "Build broke",
          target_url: "https://ci.example/1",
        },
        { context: "ci/ok", state: "success", description: "ok", target_url: "" },
      ],
    },
  });

  const failed = await forge.failedChecks("abc");
  assert.deepEqual(failed, [
    {
      name: "test",
      summary: "Tests failed\n\n1 test failed",
      output: "FAIL a.test.ts: expected 4, got 2",
      url: "https://github.com/o/r/runs/10",
    },
    {
      name: "typecheck",
      summary: "Timed out",
      output: "tsc hung",
      url: undefined,
    },
    {
      name: "ci/build",
      summary: "Build broke",
      url: "https://ci.example/1",
    },
  ]);
});

test("failedChecks falls back to check output text when job logs can't be read", async () => {
  const { forge } = stub({
    "GET /repos/o/r/commits/abc/check-runs?per_page=100&page=1": {
      check_runs: [
        {
          id: 10,
          name: "test",
          status: "completed",
          conclusion: "failure",
          app: { slug: "github-actions" },
          output: { text: "summary output" },
        },
      ],
    },
    "GET /repos/o/r/actions/jobs/10/logs": new Response("forbidden", { status: 403 }),
    "GET /repos/o/r/commits/abc/status": { statuses: [] },
  });
  const failed = await forge.failedChecks("abc");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].output, "summary output");
});

test("diff falls back to paginated /files when GitHub returns 406", async () => {
  const page1 = [
    {
      filename: "added.ts",
      status: "added",
      patch: "@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;",
    },
    {
      filename: "gone.ts",
      status: "removed",
      patch: "@@ -1,1 +0,0 @@\n-old",
    },
    {
      filename: "new name.ts",
      previous_filename: "old name.ts",
      status: "renamed",
      patch: "@@ -1,1 +1,1 @@\n-before\n+after",
    },
    {
      filename: "moved-only.ts",
      previous_filename: "orig-only.ts",
      status: "renamed",
    },
    {
      filename: "huge.bin",
      status: "modified",
    },
    {
      filename: "oversized.ts",
      status: "added",
      additions: 25_000,
      deletions: 0,
      changes: 25_000,
    },
    {
      filename: 'café "quoted".ts',
      status: "modified",
      patch: "@@ -1,1 +1,2 @@\n keep\n+added",
    },
    ...Array.from({ length: 93 }, (_, i) => ({
      filename: `gen/file-${i}.ts`,
      status: "modified",
      patch: `@@ -1,1 +1,1 @@\n-old ${i}\n+new ${i}`,
    })),
  ];
  const { forge } = stub({
    "GET /repos/o/r/pulls/7": new Response(
      JSON.stringify({ message: "Sorry, the diff exceeded the maximum number of lines (20000)" }),
      { status: 406 },
    ),
    "GET /repos/o/r/pulls/7/files?per_page=100&page=1": page1,
    "GET /repos/o/r/pulls/7/files?per_page=100&page=2": [
      {
        filename: "page2.ts",
        status: "added",
        patch: "@@ -0,0 +1,1 @@\n+tail",
      },
    ],
  });

  const diff = await forge.diff(7);
  const files = new Set(changedFiles(diff));
  for (const expected of [
    "added.ts",
    "gone.ts",
    "old name.ts",
    "new name.ts",
    "orig-only.ts",
    "moved-only.ts",
    "huge.bin",
    "oversized.ts",
    'café "quoted".ts',
    "gen/file-0.ts",
    "gen/file-92.ts",
    "page2.ts",
  ]) {
    assert.ok(files.has(expected), `expected changedFiles to include ${expected}`);
  }

  const lines = diffLines(diff);
  assert.deepEqual([...(lines.get("added.ts") ?? [])], [1, 2]);
  assert.deepEqual([...(lines.get("new name.ts") ?? [])], [1]);
  assert.deepEqual([...(lines.get('café "quoted".ts') ?? [])], [1, 2]);
  assert.deepEqual([...(lines.get("page2.ts") ?? [])], [1]);
  assert.equal(lines.has("gone.ts"), false);
  assert.equal(lines.has("moved-only.ts"), false);
  assert.equal(lines.has("huge.bin"), false);
  assert.equal(lines.has("oversized.ts"), false);

  const stats = diffStats(diff);
  assert.deepEqual(
    stats.find((s) => s.path === "oversized.ts"),
    {
      path: "oversized.ts",
      previousPath: undefined,
      added: 25_000,
      removed: 0,
      hasHunks: false,
      omitted: true,
    },
  );
  assert.equal(stats.find((s) => s.path === "moved-only.ts")?.omitted, false);
});

test("diff throws DiffTooLargeError when /files returns 422 or exceeds the 3000-file cap", async () => {
  const { forge: rejected } = stub({
    "GET /repos/o/r/pulls/7": new Response("too large", { status: 406 }),
    "GET /repos/o/r/pulls/7/files?per_page=100&page=1": new Response("too large", { status: 422 }),
  });
  await assert.rejects(rejected.diff(7), DiffTooLargeError);

  const fullPage = Array.from({ length: 100 }, (_, i) => ({
    filename: `f-${i}.ts`,
    status: "modified",
  }));
  const cappedRoutes: Routes = {
    "GET /repos/o/r/pulls/8": (call: Call) =>
      call.accept === "application/vnd.github.diff"
        ? new Response("too large", { status: 406 })
        : { ...pull({ repo: { full_name: "o/r" } }), number: 8, changed_files: 3001 },
    "GET /repos/o/r/pulls/9": (call: Call) =>
      call.accept === "application/vnd.github.diff"
        ? new Response("too large", { status: 406 })
        : { ...pull({ repo: { full_name: "o/r" } }), number: 9, changed_files: 3000 },
  };
  for (let page = 1; page <= 30; page++) {
    cappedRoutes[`GET /repos/o/r/pulls/8/files?per_page=100&page=${page}`] = fullPage;
    cappedRoutes[`GET /repos/o/r/pulls/9/files?per_page=100&page=${page}`] = fullPage;
  }
  const { forge: capped } = stub(cappedRoutes);
  await assert.rejects(capped.diff(8), DiffTooLargeError);
  assert.ok((await capped.diff(9)).includes("diff --git a/f-0.ts b/f-0.ts"));
});
