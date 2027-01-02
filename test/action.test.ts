import "./scratch.ts";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const HERE = new URL("..", import.meta.url).pathname;
const action = readFileSync(join(HERE, "action.yml"), "utf8");
const cli = ["autoreview.ts", "forges.ts", "push-app.ts", "trigger.ts"]
  .map((file) => readFileSync(join(HERE, "src", file), "utf8"))
  .join("\n");
/** Overrides for local runs, which the action has no reason to set. */
const LOCAL_ONLY = new Set(["AUTOREVIEW_FORGE"]);

test("the action passes every variable the tool reads", () => {
  // Each AUTOREVIEW_* or token variable the CLI reads is set by the action
  const read = new Set(
    [...cli.matchAll(/\b(AUTOREVIEW_[A-Z_]+|GITEA_TOKEN|GITHUB_TOKEN)\b/g)].map((m) => m[1]),
  );
  for (const name of read) {
    if (LOCAL_ONLY.has(name)) {
      continue;
    }
    assert.match(action, new RegExp(`^\\s+${name}:`, "m"), `action.yml doesn't set ${name}`);
  }
  assert.match(
    action,
    /COPILOT_GITHUB_TOKEN: .*inputs\.copilot-token .*inputs\.devcontainer == 'false' && github\.token/,
  );
});

test("the files the action runs exist", () => {
  for (const path of [
    "setup-git.sh",
    "src/autoreview.ts",
    "src/whoami.ts",
    "prompts",
    "package.json",
  ]) {
    assert.ok(existsSync(join(HERE, path)), path);
  }
});

test("setup-git points origin at the token's user and names commits after it", async () => {
  // A stub server answers who the token belongs to
  const server = createServer((request, response) => {
    const ok = request.url === "/api/v1/user" && request.headers.authorization === "token secret";
    response.writeHead(ok ? 200 : 401).end(ok ? JSON.stringify({ login: "fixer-bot" }) : "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // A checkout as actions/checkout leaves it, with its auth header
  const work = mkdtempSync(join(tmpdir(), "autoreview-action-"));
  execFileSync("git", ["init", "--quiet", work]);
  execFileSync("git", ["-C", work, "remote", "add", "origin", `${url}/o/r.git`]);
  execFileSync("git", ["-C", work, "config", `http.${url}/.extraheader`, "AUTHORIZATION: basic x"]);
  const env = {
    ...process.env,
    GITEA_ACTIONS: "true",
    PUSH_TOKEN: "secret",
    GITHUB_SERVER_URL: url,
    GITHUB_REPOSITORY: "o/r",
    GITHUB_WORKSPACE: work,
  };
  try {
    await promisify(execFile)(join(HERE, "setup-git.sh"), { env });
  } finally {
    server.close();
  }

  // The header is gone, and origin and the commit identity use the bot
  const config = (key: string) =>
    execFileSync("git", ["-C", work, "config", "--get", key], { encoding: "utf8" }).trim();
  assert.equal(
    config("remote.origin.url"),
    `http://fixer-bot:secret@127.0.0.1:${new URL(url).port}/o/r.git`,
  );
  assert.equal(config("user.name"), "fixer-bot");
  assert.throws(() => config(`http.${url}/.extraheader`));
});

/** Run setup-git.sh in a fresh checkout as GitHub Actions would, against a stub /user. */
async function setupOnGitHub(user: object | undefined): Promise<(key: string) => string> {
  const server = createServer((request, response) => {
    const ok = user && request.url === "/user" && request.headers.authorization === "Bearer t";
    response.writeHead(ok ? 200 : 403).end(ok ? JSON.stringify(user) : "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // A checkout of github.com/o/r, as actions/checkout leaves it
  const work = mkdtempSync(join(tmpdir(), "autoreview-action-"));
  execFileSync("git", ["init", "--quiet", work]);
  execFileSync("git", ["-C", work, "remote", "add", "origin", "https://github.com/o/r"]);
  const env = {
    ...process.env,
    GITHUB_ACTIONS: "true",
    GITEA_ACTIONS: "",
    GITHUB_API_URL: api,
    GITHUB_GRAPHQL_URL: `${api}/graphql`,
    PUSH_TOKEN: "t",
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_WORKSPACE: work,
  };
  try {
    await promisify(execFile)(join(HERE, "setup-git.sh"), { env });
  } finally {
    server.close();
  }
  return (key) =>
    execFileSync("git", ["-C", work, "config", "--get", key], { encoding: "utf8" }).trim();
}

test("on GitHub, the workflow's token pushes and commits as the Actions bot", async () => {
  const config = await setupOnGitHub(undefined);
  assert.equal(config("remote.origin.url"), "https://x-access-token:t@github.com/o/r.git");
  assert.equal(config("user.name"), "github-actions[bot]");
  assert.equal(config("user.email"), "41898282+github-actions[bot]@users.noreply.github.com");
});

test("on GitHub, a personal token commits as its user", async () => {
  const config = await setupOnGitHub({ login: "kurt", id: 7 });
  assert.equal(config("user.name"), "kurt");
  assert.equal(config("user.email"), "7+kurt@users.noreply.github.com");
});

test("cancelling the Deliberate step signals the tool, not only its shell", async () => {
  // The step's script, as the runner runs it
  const step = action.slice(action.indexOf("- name: Deliberate"));
  const lines = step
    .slice(step.indexOf("run: |") + "run: |".length)
    .split("\n")
    .slice(1);
  const script = lines
    .filter((line) => line.startsWith("        ") || line.trim() === "")
    .map((line) => line.slice(8))
    .join("\n");
  const dir = mkdtempSync(join(tmpdir(), "autoreview-action-"));
  writeFileSync(join(dir, "step.sh"), script);

  // A stand-in for node that notes the signal it gets
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const mark = join(dir, "mark");
  writeFileSync(
    join(bin, "node"),
    [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$@" > "${mark}.args"`,
      `trap 'echo stopped > "${mark}"; exit 143' TERM`,
      `echo ready > "${mark}.ready"`,
      "for _ in $(seq 200); do sleep 0.05; done",
    ].join("\n"),
    { mode: 0o755 },
  );

  const shell = spawn("bash", ["--noprofile", "--norc", "-eo", "pipefail", join(dir, "step.sh")], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_ACTION_PATH: HERE,
      GITHUB_WORKSPACE: dir,
      RUNNER_TEMP: dir,
      PR: "7",
      REASON: "conflict",
      HEAVY: "false",
      FIX_MINUTES: "35",
      WORK_MINUTES: "45",
    },
    stdio: "ignore",
  });
  const exited = new Promise((resolve) => shell.once("exit", resolve));
  while (!existsSync(`${mark}.ready`)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  shell.kill("SIGTERM");
  await exited;
  assert.ok(existsSync(mark), "node didn't receive the signal");
  const args = readFileSync(`${mark}.args`, "utf8");
  assert.match(args, /--fix-minutes\n35\n--work-minutes\n45\n/);
  assert.match(args, /--reason\nconflict\n/);
});

/** Run workflowrun.ts on a Gitea 1.25 workflow_run event, against stub open pull requests. */
async function pullRequestOf(run: object): Promise<string> {
  const server = createServer((request, response) => {
    const ok =
      request.url?.startsWith("/api/v1/repos/o/r/pulls?") &&
      request.headers.authorization === "token t";
    const pulls = [
      { number: 3, head: { sha: "aaa" } },
      { number: 4, head: { sha: "bbb" } },
    ];
    response.writeHead(ok ? 200 : 404).end(ok ? JSON.stringify(pulls) : "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Gitea 1.25's payload has no pull_request, and its run no pull_requests
  const dir = mkdtempSync(join(tmpdir(), "autoreview-action-"));
  const event = join(dir, "event.json");
  writeFileSync(
    event,
    JSON.stringify({
      action: "completed",
      workflow: { name: "CI" },
      workflow_run: run,
    }),
  );
  const env = {
    ...process.env,
    GITHUB_EVENT_PATH: event,
    GITHUB_SERVER_URL: url,
    GITHUB_REPOSITORY: "o/r",
    GITEA_TOKEN: "t",
  };
  try {
    const { stdout } = await promisify(execFile)("node", [join(HERE, "src/workflowrun.ts")], {
      env,
    });
    return stdout.trim();
  } finally {
    server.close();
  }
}

test("a failed Gitea workflow run is traced to the pull request it tested", async () => {
  // A pull request's run carries the pull's ref in its path, and no head branch
  const pullRun = {
    conclusion: "failure",
    path: "ci.yml@refs/pull/9/head",
    head_sha: "aaa",
  };
  assert.equal(await pullRequestOf(pullRun), "9");

  // A push's run is matched to the open pull request at the commit it tested
  const pushRun = {
    conclusion: "failure",
    path: "ci.yml@refs/heads/feature",
    head_branch: "feature",
    head_sha: "bbb",
  };
  assert.equal(await pullRequestOf(pushRun), "4");
  assert.equal(await pullRequestOf({ ...pushRun, head_sha: "ccc" }), "");
});
