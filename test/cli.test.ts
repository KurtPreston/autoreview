import "./scratch.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Checkout } from "../src/git.ts";
import { readMarker } from "../src/markers.ts";
import { FILE, finding, git, repository, running, verdict } from "./harness.ts";

const CLI = new URL("../src/autoreview.ts", import.meta.url).pathname;
const FAKE = new URL("./fake-copilot.ts", import.meta.url).pathname;

const servers: Server[] = [];
after(() => servers.forEach((server) => server.close()));

interface Write {
  method: string;
  path: string;
  body: { state?: string; description?: string; body?: string; ref?: string } | undefined;
}

/**
 * A repository whose pull request #7 has the fixer's label and a person's open thread on
 * a.ts, served by a stub Gitea that records every write. `pr` overrides its fields.
 */
async function pullRequest(
  config: object,
  pr: object | ((head: string) => object) = {},
  {
    files = {},
    lines = [2],
    onWrite,
  }: {
    files?: Record<string, string>;
    lines?: number[];
    onWrite?: (write: Write, origin: string) => void;
  } = {},
): Promise<{
  url: string;
  origin: string;
  work: string;
  writes: Write[];
}> {
  const { origin, work } = repository();
  for (const [file, contents] of Object.entries(files)) {
    writeFileSync(join(work, file), contents);
  }
  writeFileSync(join(work, ".autoreview.json"), JSON.stringify(config));
  git(work, "add", "-A");
  git(work, "commit", "--quiet", "-m", "Configure autoreview");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  const head = git(work, "rev-parse", "HEAD");
  const baseSha = git(work, "rev-parse", "main");
  execFileSync("git", ["--git-dir", origin, "update-ref", "refs/pull/7/head", head]);

  // Reflect replies on later reads so the final thread scan sees the fixer's answers.
  const comments: StubReviewComment[] = lines.map((line, index) => ({
    id: 10 + index,
    body: "Doubling overflows.",
    user: { login: "kurt" },
    path: "a.ts",
    position: line,
    original_position: line,
    resolver: null,
    created_at: "2026-01-01T00:00:00Z",
  }));
  const routes: Record<string, unknown> = {
    "/user": { login: "fixer-bot" },
    "/repos/o/r/pulls": [],
    "/repos/o/r/pulls/7.diff": git(work, "diff", "main..ferns"),
    "/repos/o/r/pulls/7/reviews": [{ id: 1, state: "COMMENT" }],
    "/repos/o/r/pulls/7/reviews/1/comments": comments,
    "/repos/o/r/issues/7/comments": [],
  };
  const writes: Write[] = [];
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) {
      text += chunk;
    }
    const path = new URL(request.url ?? "/", "http://stub").pathname.replace("/api/v1", "");
    if (request.method !== "GET") {
      const write: Write = {
        method: request.method ?? "",
        path,
        body: text ? JSON.parse(text) : undefined,
      };
      writes.push(write);
      const reply = /^\/repos\/o\/r\/pulls\/7\/comments\/(\d+)\/replies$/.exec(path);
      if (reply) {
        const target = comments.find((comment) => comment.id === Number(reply[1]));
        assert.ok(target && write.body?.body);
        comments.push({
          ...target,
          id: 10 + comments.length,
          user: { login: "fixer-bot" },
          body: write.body.body,
        });
      }
      onWrite?.(write, origin);
      response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    } else if (path === "/repos/o/r/pulls/7") {
      const current = branch(origin);
      response.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          number: 7,
          title: "Add grow",
          body: "",
          user: { login: "kurt" },
          state: "open",
          labels: [{ name: "autofix" }],
          head: { ref: "ferns", sha: current, label: "ferns", repo_id: 1 },
          base: { ref: "main", sha: baseSha, repo_id: 1 },
          ...(typeof pr === "function" ? pr(current) : pr),
        }),
      );
    } else if (path in routes) {
      const value = routes[path];
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(typeof value === "string" ? value : JSON.stringify(value));
    } else {
      response.writeHead(404).end("not found");
    }
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, origin, work, writes };
}

/** Start the CLI on pull request #7, with the fake Copilot CLI playing back these steps. */
function start(
  url: string,
  work: string,
  run: { steps: object[]; flags?: string[]; env?: NodeJS.ProcessEnv },
) {
  const { steps, flags = [], env: extraEnv = {} } = run;
  const script = join(work, "..", "steps.json");
  writeFileSync(script, JSON.stringify(steps));
  rmSync(`${script}.count`, { force: true });
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^(AUTOREVIEW_|GITHUB_|GITEA_|GH_|COPILOT_)/.test(name)) {
      env[name] = value;
    }
  }
  Object.assign(env, {
    GITHUB_SERVER_URL: url,
    GITHUB_REPOSITORY: "o/r",
    AUTOREVIEW_FORGE: "gitea",
    GITEA_TOKEN: "secret",
    AUTOREVIEW_COPILOT: FAKE,
    FAKE_COPILOT: script,
    ...extraEnv,
  });
  const child = spawn(
    process.execPath,
    [CLI, "run", "--pr", "7", "--repo", work, "--checkout", work, ...flags],
    { env, stdio: ["ignore", "ignore", "pipe"] },
  );
  let log = "";
  child.stderr.on("data", (chunk) => (log += chunk));
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  return { child, exited, log: () => log };
}

const fixed = {
  write: { "a.ts": FILE.replace("n * 2", "Math.min(n * 2, 100)") },
  stdout: JSON.stringify({ key: "T1", action: "fix", body: "Capped it.", commit: "Cap growth" }),
};
const documented = {
  stdout: JSON.stringify({ key: "T2", action: "fix", body: "Documented.", commit: "Document cap" }),
  write: { "README.md": "Growth is capped at 100.\n" },
};

/** Wait for a condition, failing with what was awaited and the run's log. */
async function until(
  done: () => boolean,
  waiting: { what: string; log: () => string; ms?: number },
): Promise<void> {
  const deadline = Date.now() + (waiting.ms ?? 20_000);
  while (!done()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${waiting.what}:\n${waiting.log()}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took over ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Where the pull request's branch is in the origin. */
function branch(origin: string): string {
  return execFileSync("git", ["--git-dir", origin, "rev-parse", "ferns"], {
    encoding: "utf8",
  }).trim();
}

test("two incremental pushes dispatch configured CI just once, after the final head", async () => {
  const { url, origin, work, writes } = await pullRequest(
    { dispatch: ["checks.yml"], maxRounds: 1 },
    {},
    { lines: [2, 1] },
  );
  const head = branch(origin);
  const run = start(url, work, {
    steps: [fixed, documented],
  });
  assert.equal(await within(run.exited, 20_000, "the run"), 0, run.log());
  assert.equal(git(origin, "rev-parse", "ferns~2"), head);
  const dispatches = writes.filter((write) => write.path.endsWith("/dispatches"));
  assert.equal(dispatches.length, 1);
  assert.deepEqual(dispatches[0].body, { ref: "ferns" });
  const statusPath = `/repos/o/r/statuses/${branch(origin)}`;
  const finalStatus = writes.find(
    (write) => write.path === statusPath && write.body?.state === "success",
  );
  assert.ok(finalStatus && writes.indexOf(finalStatus) < writes.indexOf(dispatches[0]), run.log());
});

/** Advance the pull request's branch in `origin` with a new author commit. */
function advanceBranch(origin: string): { previous: string; next: string } {
  const previous = branch(origin);
  const tree = git(origin, "rev-parse", "ferns^{tree}");
  const next = git(
    origin,
    "-c",
    "user.name=Author",
    "-c",
    "user.email=author@example.com",
    "commit-tree",
    tree,
    "-p",
    previous,
    "-m",
    "Author commit",
  );
  git(origin, "update-ref", "refs/heads/ferns", next);
  return { previous, next };
}

test("dispatch is skipped when the branch advances after the last fix without another push", async () => {
  let pushed = "";
  let theirs = "";
  const { url, origin, work, writes } = await pullRequest(
    { dispatch: ["checks.yml"], maxRounds: 1 },
    {},
    {
      lines: [2, 1],
      onWrite: (write, repo) => {
        if (!theirs && write.path === "/repos/o/r/pulls/7/comments/10/replies") {
          ({ previous: pushed, next: theirs } = advanceBranch(repo));
        }
      },
    },
  );
  const run = start(url, work, {
    steps: [fixed, { stdout: JSON.stringify({ action: "reply", body: "Explained." }) }],
  });
  assert.equal(await within(run.exited, 20_000, "the run"), 0, run.log());
  assert.ok(pushed && theirs && pushed !== theirs, run.log());
  assert.equal(branch(origin), theirs);
  assert.doesNotMatch(run.log(), /"stopped"/);
  assert.ok(!writes.some((write) => write.path.endsWith("/dispatches")), run.log());
  assert.match(
    run.log(),
    new RegExp(`skipped dispatch: ferns moved from ${pushed.slice(0, 7)} to ${theirs.slice(0, 7)}`),
  );
});

test("a CLI run exits nonzero without dispatching when the branch moves between fixes", async () => {
  let pushed = "";
  let theirs = "";
  const { url, origin, work, writes } = await pullRequest(
    { dispatch: ["checks.yml"], maxRounds: 1 },
    {},
    {
      lines: [2, 1],
      onWrite: (write, repo) => {
        if (!theirs && write.path === "/repos/o/r/pulls/7/comments/10/replies") {
          ({ previous: pushed, next: theirs } = advanceBranch(repo));
        }
      },
    },
  );
  const run = start(url, work, {
    steps: [fixed, documented],
  });
  assert.equal(await within(run.exited, 20_000, "the run"), 1, run.log());
  assert.ok(pushed && theirs && pushed !== theirs, run.log());
  assert.equal(branch(origin), theirs);
  assert.match(run.log(), /"stopped":"ferns moved during the run; review the new head"/);
  assert.ok(!writes.some((write) => write.path.endsWith("/dispatches")), run.log());
  const statuses = writes.filter((write) => write.path === `/repos/o/r/statuses/${pushed}`);
  assert.equal(statuses.at(-1)?.body?.state, "error", run.log());
});

test("a CLI run cancelled during a slow push marks the pushed commit stopped before exiting", async () => {
  const { url, origin, work, writes } = await pullRequest({});

  // The push takes a moment after it starts
  const pushing = join(work, "..", "pushing");
  const hook = join(origin, "hooks", "pre-receive");
  writeFileSync(hook, `#!/bin/sh\ntouch "${pushing}"\nsleep 1\n`, { mode: 0o755 });

  // The job is cancelled while the fix is being pushed
  const first = branch(origin);
  const run = start(url, work, { steps: [fixed] });
  await until(() => existsSync(pushing), { what: "the push", log: run.log });
  run.child.kill("SIGTERM");
  const code = await within(run.exited, 6000, "stopping");
  assert.notEqual(code, 0);

  // The push landed, and its commit got the run's ending before the process exited
  await until(() => branch(origin) !== first, { what: "the push to land", log: run.log });
  const pushed = branch(origin);
  const statuses = writes.filter((write) => write.path === `/repos/o/r/statuses/${pushed}`);
  assert.deepEqual(
    [statuses.at(-1)?.body?.state, statuses.at(-1)?.body?.description],
    ["error", "Stopped: cancelled by SIGTERM"],
    run.log(),
  );

  // The abandoned round replies to nothing
  assert.ok(!writes.some((write) => write.path.endsWith("/replies")), run.log());
});

test("a CLI run cancelled during a check stops the check's own child processes", async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), "autoreview-cli-")), "sleep.pid");
  const { url, origin, work, writes } = await pullRequest({
    checks: [`sleep 30 & echo $! > "${pidFile}"; wait`],
  });
  const head = branch(origin);

  // The job is cancelled while a check's child process runs
  const run = start(url, work, { steps: [fixed] });
  await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", {
    what: "the check",
    log: run.log,
  });
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(running(pid));
  run.child.kill("SIGTERM");
  await within(run.exited, 6000, "stopping");

  // Nothing the check started outlives the run, and nothing was pushed
  await until(() => !running(pid), { what: "the check's child to stop", log: run.log, ms: 1000 });
  const statuses = writes.filter((write) => write.path === `/repos/o/r/statuses/${head}`);
  assert.equal(statuses.at(-1)?.body?.description, "Stopped: cancelled by SIGTERM", run.log());
  assert.equal(branch(origin), head);
});

test("a trusted CLI run takes its config from the base and posts the notice once", async () => {
  // The pull request's own config fails every check, which only the base's absence of one avoids
  const { url, origin, work, writes } = await pullRequest({ checks: ["false"] });
  const head = branch(origin);
  const run = start(url, work, {
    steps: [fixed],
    flags: ["--trusted-config", "--notice", "Pilot."],
  });
  const posts = () => writes.filter((write) => write.body?.body !== undefined);
  await until(() => branch(origin) !== head && posts().length > 0, {
    what: "the fix to land and be answered",
    log: run.log,
  });
  run.child.kill("SIGTERM");
  await within(run.exited, 6000, "stopping");

  // The fix passed the base's checks and was pushed, and the notice was posted once
  const notices = posts().filter((post) => post.body?.body?.startsWith("Pilot."));
  assert.equal(notices.length, 1, run.log());
  assert.equal(notices[0].path, "/repos/o/r/issues/7/comments");
});

test("a broken dev container declaration has no effect on a host run", async () => {
  const { url, work, origin } = await pullRequest(
    {},
    {},
    { files: { ".devcontainer.json": "invalid" } },
  );
  const head = branch(origin);
  const run = start(url, work, { steps: [fixed] });
  await until(() => branch(origin) !== head, { what: "host fix", log: run.log });
  run.child.kill("SIGTERM");
  await within(run.exited, 6000, "stopping");
});

test("container mode cannot run untrusted setup with --trusted-config", async () => {
  const { url, work, writes } = await pullRequest({});
  const run = start(url, work, { steps: [], flags: ["--trusted-config", "--devcontainer"] });
  assert.notEqual(await run.exited, 0);
  assert.match(run.log(), /cannot be used with --trusted-config/);
  assert.deepEqual(writes, []);
});

test("a missing container definition fails the status instead of running on the host", async () => {
  const { url, work, writes } = await pullRequest({});
  const run = start(url, work, { steps: [fixed], flags: ["--devcontainer"] });
  assert.notEqual(await run.exited, 0);
  assert.match(run.log(), /expected exactly one/);
  assert.equal(writes.at(-1)?.body?.state, "error");
  assert.ok(!existsSync(join(work, "..", "steps.json.log")));
});

for (const [what, pr] of [
  ["an unlabelled", { labels: [] }],
  ["a closed", { state: "closed" }],
  [
    "a reviewer-only fork",
    (head: string) => ({
      labels: [{ name: "autoreview" }],
      head: { ref: "ferns", sha: head, label: "fork:ferns", repo_id: 2 },
    }),
  ],
] as const) {
  test(`a CLI run skipping ${what} pull request posts no notice`, async () => {
    const { url, work, writes } = await pullRequest({}, pr);
    const run = start(url, work, { steps: [], flags: ["--notice", "Pilot.", "--devcontainer"] });
    assert.equal(await within(run.exited, 20_000, "the run"), 0, run.log());
    assert.match(run.log(), /"skipped"/);
    assert.deepEqual(writes, [], run.log());
  });
}

test("a forced CLI run on an unlabelled pull request posts the notice", async () => {
  const { url, work, writes } = await pullRequest({}, { labels: [] });
  const run = start(url, work, { steps: [fixed], flags: ["--force", "--notice", "Pilot."] });
  const notices = () => writes.filter((write) => write.body?.body?.startsWith("Pilot."));
  await until(() => notices().length > 0, { what: "the notice", log: run.log });
  run.child.kill("SIGTERM");
  await within(run.exited, 6000, "stopping");
  assert.equal(notices().length, 1, run.log());
  assert.equal(notices()[0].path, "/repos/o/r/issues/7/comments");
});

/**
 * Fake `devcontainer` and `docker` executables on PATH that run commands on the host
 * and fail `docker rm` so container.close() rejects during teardown.
 */
function failingContainerCleanupBin(work: string, script: string): string {
  const root = join(work, "..");
  const bin = join(root, "bin");
  const tasksFile = join(root, "tasks-host");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "devcontainer"),
    `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "read-configuration") {
  process.stdout.write(JSON.stringify({ configuration: { image: "fake" } }) + "\\n");
  process.exit(0);
}
if (cmd === "up") {
  let workspace = "";
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--workspace-folder") workspace = rest[++i];
    if (rest[i] === "--mount") {
      const m = /source=([^,]+)/.exec(rest[++i]);
      if (m) writeFileSync(${JSON.stringify(tasksFile)}, m[1]);
    }
  }
  process.stdout.write(JSON.stringify({ containerId: "fake-1", remoteWorkspaceFolder: workspace }) + "\\n");
  process.exit(0);
}
if (cmd === "exec") {
  const args = [];
  let workspace = process.cwd();
  for (let i = 0; i < rest.length; i++) {
    if (["--container-id", "--workspace-folder", "--config", "--override-config"].includes(rest[i])) {
      if (rest[i] === "--workspace-folder") workspace = rest[i + 1];
      i++;
      continue;
    }
    args.push(rest[i]);
  }
  const tasksHost = readFileSync(${JSON.stringify(tasksFile)}, "utf8");
  if (args[0] === "git" && args[1] === "config" && args[2] === "--global") process.exit(0);
  if (args[0] === "cp" && args[3] === "/tmp/autoreview-home") process.exit(0);
  if (args[0] === "sh" && args[1] === "-c" && args[2].startsWith("uname -m;")) {
    process.stdout.write("x86_64\\nglibc\\n");
    process.exit(0);
  }
  const mapped = args.map((arg) => arg.replace(/\\/tmp\\/autoreview(?=\\/|$)/g, tasksHost));
  const result = spawnSync(mapped[0], mapped.slice(1), {
    cwd: workspace,
    stdio: "inherit",
    env: { ...process.env, FAKE_COPILOT: ${JSON.stringify(script)} },
  });
  process.exit(result.status ?? 1);
}
process.exit(1);
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
case "$1" in
  info) printf '29.0.0\\n' ;;
  ps) printf 'fake-1\\n' ;;
  inspect) printf 'sha256:fake\\n' ;;
  rm) printf 'docker rm failed: daemon unreachable\\n' >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  return bin;
}

test("a container cleanup failure after a push still dispatches workflows and then surfaces the error", async () => {
  const { url, origin, work, writes } = await pullRequest(
    { dispatch: ["checks.yml"] },
    {},
    { files: { ".devcontainer.json": '{"image":"fake"}' } },
  );
  const head = branch(origin);
  const bin = failingContainerCleanupBin(work, join(work, "..", "steps.json"));
  const run = start(url, work, {
    steps: [fixed],
    flags: ["--devcontainer"],
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      COPILOT_GITHUB_TOKEN: "separate-copilot",
    },
  });
  const code = await within(run.exited, 20_000, "the run");
  assert.notEqual(code, 0, run.log());
  assert.notEqual(branch(origin), head, run.log());
  const dispatch = writes.find(
    (write) => write.path === "/repos/o/r/actions/workflows/checks.yml/dispatches",
  );
  assert.deepEqual(dispatch?.body, { ref: "ferns" }, run.log());
  assert.match(run.log(), /"commits":\[/);
  assert.match(run.log(), /docker rm failed: daemon unreachable/);
});

test("a container cleanup failure does not mask an earlier deliberation error", async () => {
  const { url, work, writes } = await pullRequest(
    { dispatch: ["checks.yml"] },
    {},
    { files: { ".devcontainer.json": '{"image":"fake"}' } },
  );
  const bin = failingContainerCleanupBin(work, join(work, "..", "steps.json"));
  const run = start(url, work, {
    steps: [{ exit: 1, stdout: "agent exploded" }],
    flags: ["--devcontainer"],
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      COPILOT_GITHUB_TOKEN: "separate-copilot",
    },
  });
  const code = await within(run.exited, 20_000, "the run");
  assert.notEqual(code, 0, run.log());
  assert.match(
    run.log(),
    /dev container cleanup failed: [\s\S]*docker rm failed: daemon unreachable/,
  );
  assert.match(run.log(), /AgentError: .*agent exploded/);
  assert.ok(!writes.some((write) => write.path.endsWith("/dispatches")), run.log());
});

interface StubReviewComment {
  id: number;
  body: string;
  user: { login: string };
  path: string;
  position: number;
  original_position: number;
  resolver: { login: string } | null;
  created_at: string;
}

/** A stateful stub Gitea whose PR head, diff, reviews, replies and comments persist across reruns. */
async function livePullRequest(config: object): Promise<{
  url: string;
  origin: string;
  work: string;
  writes: Write[];
  reviews: Map<number, StubReviewComment[]>;
  setPullBaseSha: (sha: string | undefined) => void;
}> {
  const { origin, work } = repository();
  writeFileSync(join(work, ".autoreview.json"), JSON.stringify(config));
  git(work, "add", "-A");
  git(work, "commit", "--quiet", "-m", "Configure autoreview");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  const reviews = new Map<number, StubReviewComment[]>();
  const issueComments: { id: number; body: string; user: { login: string }; created_at: string }[] =
    [];
  const writes: Write[] = [];
  let nextReviewId = 1;
  let nextCommentId = 10;
  let staleBaseSha: string | undefined;

  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) {
      text += chunk;
    }
    const path = new URL(request.url ?? "/", "http://stub").pathname.replace("/api/v1", "");
    const payload = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    if (request.method !== "GET") {
      writes.push({
        method: request.method ?? "",
        path,
        body: payload as Write["body"],
      });
      if (request.method === "POST" && path === "/repos/o/r/pulls/7/reviews") {
        const id = nextReviewId++;
        const rawComments = (payload?.comments ?? []) as {
          path: string;
          new_position: number;
          body: string;
        }[];
        reviews.set(
          id,
          rawComments.map((comment) => ({
            id: nextCommentId++,
            body: comment.body,
            user: { login: "fixer-bot" },
            path: comment.path,
            position: comment.new_position,
            original_position: comment.new_position,
            resolver: null,
            created_at: "2026-01-01T00:00:00Z",
          })),
        );
      } else if (request.method === "POST" && path === "/repos/o/r/issues/7/comments") {
        issueComments.push({
          id: nextCommentId++,
          body: String(payload?.body ?? ""),
          user: { login: "fixer-bot" },
          created_at: "2026-01-01T00:00:00Z",
        });
      } else {
        const replyMatch = /^\/repos\/o\/r\/pulls\/7\/comments\/(\d+)\/replies$/.exec(path);
        const resolveMatch = /^\/repos\/o\/r\/pulls\/comments\/(\d+)\/resolve$/.exec(path);
        if (replyMatch) {
          const id = Number(replyMatch[1]);
          for (const comments of reviews.values()) {
            const target = comments.find((comment) => comment.id === id);
            if (target) {
              comments.push({
                id: nextCommentId++,
                body: String(payload?.body ?? ""),
                user: { login: "fixer-bot" },
                path: target.path,
                position: target.position,
                original_position: target.original_position,
                resolver: null,
                created_at: "2026-01-01T00:00:00Z",
              });
              break;
            }
          }
        } else if (resolveMatch) {
          const id = Number(resolveMatch[1]);
          for (const comments of reviews.values()) {
            const target = comments.find((comment) => comment.id === id);
            if (target) {
              target.resolver = { login: "fixer-bot" };
              break;
            }
          }
        }
      }
      response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
      return;
    }

    if (path === "/user") {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ login: "fixer-bot" }));
    } else if (path === "/repos/o/r/pulls/7") {
      const head = branch(origin);
      const baseSha = staleBaseSha ?? git(origin, "rev-parse", "main");
      execFileSync("git", ["--git-dir", origin, "update-ref", "refs/pull/7/head", head]);
      response.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          number: 7,
          title: "Add grow",
          body: "",
          user: { login: "kurt" },
          state: "open",
          labels: [{ name: "autoreview" }, { name: "autofix" }],
          head: { ref: "ferns", sha: head, label: "ferns", repo_id: 1 },
          base: { ref: "main", sha: baseSha, repo_id: 1 },
        }),
      );
    } else if (path === "/repos/o/r/branches/main") {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ name: "main", commit: { id: git(origin, "rev-parse", "main") } }));
    } else if (path === "/repos/o/r/pulls") {
      response.end("[]");
    } else if (path === "/repos/o/r/labels") {
      response.end(JSON.stringify([{ id: 1, name: "needs-author" }]));
    } else if (path === "/repos/o/r/pulls/7.diff") {
      response
        .writeHead(200, { "Content-Type": "text/plain" })
        .end(git(origin, "diff", "main..ferns"));
    } else if (path === "/repos/o/r/pulls/7/reviews") {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify([...reviews.keys()].map((id) => ({ id, state: "COMMENT" }))));
    } else if (path === "/repos/o/r/issues/7/comments") {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(issueComments));
    } else {
      const commentsMatch = /^\/repos\/o\/r\/pulls\/7\/reviews\/(\d+)\/comments$/.exec(path);
      const list = commentsMatch ? reviews.get(Number(commentsMatch[1])) : undefined;
      if (list) {
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(list));
      } else {
        response.writeHead(404).end("not found");
      }
    }
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    origin,
    work,
    writes,
    reviews,
    setPullBaseSha: (sha) => {
      staleBaseSha = sha;
    },
  };
}

test("four fixes out of five leave a red final head but a successful CLI run", async () => {
  const { url, origin, work, writes, reviews } = await livePullRequest({ fixChecks: false });
  const lines = [1, 2, 3, 4, 5];
  const source = (fixedCount: number) =>
    lines.map((n) => `export const limit${n} = ${n <= fixedCount ? 100 : -1};\n`).join("");
  writeFileSync(join(work, "a.ts"), source(0));
  git(work, "commit", "--quiet", "-am", "Set limits");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  const first = branch(origin);

  const findings = lines.map((line) => ({
    ...finding,
    line,
    severity: line === 5 ? "blocker" : "major",
    body: "Negative limit.",
  }));
  const repaired = lines.slice(0, 4);
  const run = start(url, work, {
    steps: [
      { stdout: JSON.stringify({ summary: "Invalid limits.", findings }) },
      ...repaired.map((line) => ({
        stdout: JSON.stringify({
          key: `T${line}`,
          action: "fix",
          body: "Capped it.",
          commit: "Cap growth",
        }),
        write: { "a.ts": source(line) },
      })),
      { stdout: JSON.stringify({ action: "defer", body: "What is the last limit?" }) },
      { stdout: JSON.stringify(verdict("resolved")(repaired.map((n) => `a.ts:+${n}`))) },
    ],
  });
  assert.equal(await within(run.exited, 20_000, "the run"), 0, run.log());

  const head = branch(origin);
  assert.equal(git(origin, "rev-parse", "ferns~4"), first);
  const statuses = writes.filter((write) => write.path.includes("/statuses/"));
  assert.equal(statuses.filter((s) => s.body?.state === "success").length, 4);
  assert.equal(statuses.at(-1)?.path, `/repos/o/r/statuses/${head}`);
  assert.equal(statuses.at(-1)?.body?.state, "failure");
  const threads = reviews.get(1);
  assert.ok(threads);
  assert.equal(threads.filter((c) => c.resolver).length, 4);
  const summary = writes.findLast((write) => write.path.endsWith("/issues/7/comments"));
  assert.deepEqual(readMarker(summary?.body?.body ?? ""), {
    role: "reviewer",
    kind: "summary",
    head,
    baseRef: "main",
    handoff: { version: 1, pr: 7, items: [{ kind: "thread", commentId: threads[4].id }] },
  });
});

test("rerunning an interrupted synchronize workflow resumes on the fixer-authored head instead of skipping", async () => {
  const { url, origin, work, writes, reviews } = await livePullRequest({ fixChecks: false });
  const triggerSha = branch(origin);

  // First attempt: human push triggers synchronize; fix 1 pushes, then fix 2 fails
  const first = start(url, work, {
    env: { AUTOREVIEW_EVENT: "synchronize", AUTOREVIEW_EVENT_SHA: triggerSha },
    steps: [
      {
        stdout: JSON.stringify({
          summary: "Two problems.",
          findings: [
            {
              path: "a.ts",
              line: 2,
              severity: "major",
              body: "Doubling overflows.",
              forAuthor: false,
            },
            {
              path: "a.ts",
              line: 1,
              severity: "minor",
              body: "Document the limit.",
              forAuthor: false,
            },
          ],
        }),
      },
      fixed,
      { exit: 1, stdout: "fixer failed" },
    ],
  });
  assert.notEqual(await within(first.exited, 20_000, "first run"), 0, first.log());
  const pushed = branch(origin);
  assert.notEqual(pushed, triggerSha);
  assert.equal(git(origin, "rev-parse", "ferns^"), triggerSha);
  const firstStatus = writes.filter((write) => write.path === `/repos/o/r/statuses/${pushed}`);
  assert.equal(firstStatus.at(-1)?.body?.state, "error", first.log());

  // Workflow rerun: same synchronize event and trigger commit, while PR head is now the fixer commit
  const rerun = start(url, work, {
    env: { AUTOREVIEW_EVENT: "synchronize", AUTOREVIEW_EVENT_SHA: triggerSha },
    steps: [
      { stdout: JSON.stringify({ summary: "Looks fine.", findings: [] }) },
      { stdout: JSON.stringify({ action: "reply", body: "It is self-explanatory." }) },
      {
        stdout: JSON.stringify({
          threads: [
            { key: "a.ts:+2", verdict: "resolved", body: "Fixed." },
            { key: "a.ts:+1", verdict: "resolved", body: "Fair." },
          ],
          findings: [],
        }),
      },
    ],
  });
  assert.equal(await within(rerun.exited, 20_000, "workflow rerun"), 0, rerun.log());
  assert.doesNotMatch(rerun.log(), /skipped, since autoreview's own push started this run/);
  assert.match(rerun.log(), /"resolved":2/);
  const comments = [...reviews.values()].flat();
  assert.equal(comments.filter((comment) => comment.resolver !== null).length, 2);
  const rerunStatus = writes.filter((write) => write.path === `/repos/o/r/statuses/${pushed}`);
  assert.equal(rerunStatus.at(-1)?.body?.state, "success", rerun.log());

  // A synchronize event triggered by autoreview's own pushed commit is still skipped
  const writesBefore = writes.length;
  const selfTriggered = start(url, work, {
    env: { AUTOREVIEW_EVENT: "synchronize", AUTOREVIEW_EVENT_SHA: pushed },
    steps: [],
  });
  assert.equal(
    await within(selfTriggered.exited, 20_000, "self-triggered run"),
    0,
    selfTriggered.log(),
  );
  assert.match(selfTriggered.log(), /skipped, since autoreview's own push started this run/);
  assert.equal(writes.length, writesBefore);
});

test("dev-container mode skips a self-triggered push even when force-pushed outside the head's ancestry", async () => {
  const { url, origin, work, writes } = await pullRequest({});
  const before = branch(origin);

  // Autoreview pushes a fix commit, then a human force-pushes a divergent commit onto the branch
  const checkout = new Checkout(work);
  writeFileSync(join(work, "a.ts"), FILE.replace("n * 2", "Math.min(n * 2, 100)"));
  const own = await checkout.commitAll("ferns: Cap growth");
  assert.ok(own);
  git(work, "push", "--quiet", "origin", `${own}:refs/heads/ferns`);

  git(work, "checkout", "--quiet", "--detach", before);
  writeFileSync(join(work, "a.ts"), FILE.replace("n * 2", "n * 3"));
  git(work, "commit", "--quiet", "-am", "Force-pushed rewrite");
  const rewritten = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "--force", "origin", `${rewritten}:refs/heads/ferns`);
  execFileSync("git", ["--git-dir", origin, "update-ref", "refs/pull/7/head", rewritten]);
  assert.throws(() => git(work, "merge-base", "--is-ancestor", own, rewritten));

  // Case 1: triggering commit exists in the host checkout, not in the current PR head's ancestry
  const fromHost = start(url, work, {
    flags: ["--devcontainer"],
    env: { AUTOREVIEW_EVENT: "synchronize", AUTOREVIEW_EVENT_SHA: own },
    steps: [fixed],
  });
  assert.equal(await within(fromHost.exited, 20_000, "devcontainer host check"), 0, fromHost.log());
  assert.match(fromHost.log(), /skipped, since autoreview's own push started this run/);
  assert.deepEqual(writes, [], fromHost.log());

  // Case 2: a fresh clone lacks the orphaned commit locally and fetches it from origin via source
  execFileSync("git", ["--git-dir", origin, "config", "uploadpack.allowAnySHA1InWant", "true"]);
  const fresh = join(mkdtempSync(join(tmpdir(), "autoreview-fresh-")), "work");
  execFileSync("git", ["clone", "--quiet", "--no-local", origin, fresh]);
  assert.equal(await new Checkout(fresh).hasCommit(own), false);
  const fromOrigin = start(url, fresh, {
    flags: ["--devcontainer"],
    env: { AUTOREVIEW_EVENT: "synchronize", AUTOREVIEW_EVENT_SHA: own },
    steps: [fixed],
  });
  assert.equal(
    await within(fromOrigin.exited, 20_000, "devcontainer origin fetch check"),
    0,
    fromOrigin.log(),
  );
  assert.match(fromOrigin.log(), /skipped, since autoreview's own push started this run/);
  assert.deepEqual(writes, [], fromOrigin.log());
});

test("rebasing a fixer-authored tip runs a full review instead of skipping as an own push", async () => {
  const { url, origin, work, writes } = await livePullRequest({ fixChecks: false });
  const initialHead = branch(origin);

  // First run: reviewer raises a finding and the fixer pushes a commit with the fixer trailer
  const first = start(url, work, {
    env: { AUTOREVIEW_EVENT: "opened", AUTOREVIEW_EVENT_SHA: initialHead },
    steps: [
      {
        stdout: JSON.stringify({
          summary: "One problem.",
          findings: [
            {
              path: "a.ts",
              line: 2,
              severity: "major",
              body: "Doubling overflows.",
              forAuthor: false,
            },
          ],
        }),
      },
      fixed,
      {
        stdout: JSON.stringify({
          threads: [{ key: "a.ts:+2", verdict: "resolved", body: "Fixed." }],
          findings: [],
        }),
      },
    ],
  });
  assert.equal(await within(first.exited, 20_000, "initial run"), 0, first.log());
  const pushed = branch(origin);
  assert.notEqual(pushed, initialHead);
  assert.equal(await new Checkout(work).isOwn(pushed), true);

  // A synchronize event for the fixer's own fast-forward push is skipped
  const writesBeforeSkip = writes.length;
  const selfTriggered = start(url, work, {
    env: {
      AUTOREVIEW_EVENT: "synchronize",
      AUTOREVIEW_EVENT_SHA: pushed,
      AUTOREVIEW_EVENT_BEFORE: initialHead,
    },
    steps: [],
  });
  assert.equal(
    await within(selfTriggered.exited, 20_000, "self-triggered run"),
    0,
    selfTriggered.log(),
  );
  assert.match(selfTriggered.log(), /skipped, since autoreview's own push started this run/);
  assert.equal(writes.length, writesBeforeSkip);

  // Advance main and rebase the branch (replaying the fixer commit at the tip), then force-push
  git(work, "checkout", "--quiet", "main");
  writeFileSync(join(work, "README.md"), "updated main\n");
  git(work, "commit", "--quiet", "-am", "Advance main");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/main");
  git(work, "checkout", "--quiet", "-B", "ferns", pushed);
  git(work, "rebase", "--quiet", "main");
  const rebased = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "--force", "origin", "HEAD:refs/heads/ferns");
  assert.notEqual(rebased, pushed);
  assert.equal(await new Checkout(work).isOwn(rebased), true);
  assert.throws(() => git(work, "merge-base", "--is-ancestor", pushed, rebased));

  // The synchronize event for the author's force-push runs a full review
  const afterRebase = start(url, work, {
    env: {
      AUTOREVIEW_EVENT: "synchronize",
      AUTOREVIEW_EVENT_SHA: rebased,
      AUTOREVIEW_EVENT_BEFORE: pushed,
    },
    steps: [{ stdout: JSON.stringify({ summary: "Reviewed restack.", findings: [] }) }],
  });
  assert.equal(await within(afterRebase.exited, 20_000, "post-rebase run"), 0, afterRebase.log());
  assert.doesNotMatch(afterRebase.log(), /skipped, since autoreview's own push started this run/);
  assert.match(
    afterRebase.log(),
    /couldn't diff from the previous review; reviewing the whole pull request/,
  );
  assert.match(afterRebase.log(), /reviewing the pull request/);
  const comments = writes
    .filter((write) => write.path === "/repos/o/r/issues/7/comments")
    .map((write) => write.body?.body ?? "");
  assert.ok(
    comments.some((body) => body.includes("Reviewed restack.")),
    afterRebase.log(),
  );
  assert.ok(
    comments.some((body) => body.includes(`"kind":"summary","head":"${rebased}"`)),
    afterRebase.log(),
  );
});

test("a conflict wake-up resolves conflicts on an already-reviewed head even when pull.base.sha is stale", async () => {
  const { url, origin, work, writes, setPullBaseSha } = await livePullRequest({ fixChecks: false });
  const initialBase = git(origin, "rev-parse", "main");
  const reviewedHead = branch(origin);

  // Initial review marks the current PR head as reviewed with no open threads
  const first = start(url, work, {
    steps: [{ stdout: JSON.stringify({ summary: "Looks good.", findings: [] }) }],
  });
  assert.equal(await within(first.exited, 20_000, "initial review"), 0, first.log());
  assert.equal(branch(origin), reviewedHead);

  // Advance main on origin from a separate clone so `work` does not yet have the new base commit
  const other = join(mkdtempSync(join(tmpdir(), "autoreview-other-")), "work");
  execFileSync("git", ["clone", "--quiet", origin, other]);
  git(other, "config", "user.name", "Other");
  git(other, "config", "user.email", "other@example.com");
  git(other, "checkout", "--quiet", "main");
  writeFileSync(join(other, "a.ts"), "export function grow(n) {\n  return n + n;\n}\n");
  git(other, "add", "a.ts");
  git(other, "commit", "--quiet", "-m", "Add competing grow on main");
  git(other, "push", "--quiet", "origin", "HEAD:refs/heads/main");
  const liveBase = git(origin, "rev-parse", "main");
  assert.notEqual(liveBase, initialBase);
  assert.equal(await new Checkout(work).hasCommit(liveBase), false);

  // Simulate a forge whose /pulls/7 payload lags on base.sha while /branches/main has the live tip
  setPullBaseSha(initialBase);

  // Conflict wake-up fetches the live base, resolves the conflict, pushes a merge commit, and reviews it
  const conflictRun = start(url, work, {
    flags: ["--reason", "conflict"],
    steps: [
      {
        write: { "a.ts": "export function grow(n) {\n  return n * 2 + 1;\n}\n" },
        stage: ["a.ts"],
        stdout: JSON.stringify({
          action: "fix",
          body: "Resolved conflict in a.ts.",
          commit: "Merge main and resolve a.ts conflict",
        }),
      },
      { stdout: JSON.stringify({ summary: "Conflict resolution looks clean.", findings: [] }) },
    ],
  });
  assert.equal(await within(conflictRun.exited, 20_000, "conflict wake-up"), 0, conflictRun.log());
  const mergedHead = branch(origin);
  assert.notEqual(mergedHead, reviewedHead, conflictRun.log());
  assert.deepEqual(
    git(origin, "rev-list", "--parents", "-n", "1", mergedHead).split(" ").slice(1),
    [reviewedHead, liveBase],
  );
  const finalStatus = writes.findLast(
    (write) => write.path === `/repos/o/r/statuses/${mergedHead}`,
  );
  assert.equal(finalStatus?.body?.state, "success", conflictRun.log());
  assert.match(
    conflictRun.log(),
    /resolving merge conflicts against main in 1 conflicting file: a\.ts/,
  );
});
