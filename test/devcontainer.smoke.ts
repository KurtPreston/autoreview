// Exercise the real Dev Container CLI against a scratch repository, never a live forge.
import "./scratch.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { Checkout } from "../src/git.ts";
import { copilotAgents } from "../src/agents.ts";
import { DEFAULTS, parseConfig } from "../src/config.ts";
import { deliberate, status } from "../src/loop.ts";
import { readMarker } from "../src/markers.ts";
import { followCheckout, MemoryForge } from "../src/memory.ts";
import { projectWorkspace } from "../src/workspace.ts";
import { finding, git, key, seedFinding, setup, verdict } from "./harness.ts";

const image = "node:22-bookworm";
const options = { log: console.log, usesToken: () => false };
process.env.COPILOT_GITHUB_TOKEN = "synthetic-copilot";
process.env.COPILOT_HOME = join(tmpdir(), "test-home");
process.env.AUTOREVIEW_COPILOT = "/tmp/fixture-tool.ts";
process.env.GITHUB_TOKEN = "synthetic-forge";

async function fixture(t: TestContext, config: object, files: Record<string, string> = {}) {
  const { work, origin, store } = setup({});
  const folder = join(work, ".devcontainer");
  mkdirSync(folder);
  const remoteEnv = { FAKE_COPILOT: "/tmp/autoreview/steps.json" };
  const onCreateCommand =
    "test ! -e /tmp/fixture-tool.ts && cp .devcontainer/fake-copilot.ts /tmp/fixture-tool.ts";
  writeFileSync(
    join(folder, "devcontainer.json"),
    JSON.stringify({ remoteEnv, onCreateCommand, ...config }),
  );
  mkdirSync(join(work, "nested"));
  writeFileSync(
    join(work, "nested/.autoreview.json"),
    JSON.stringify({ checks: ["/tmp/fixture-tool.ts --check"] }),
  );
  copyFileSync(new URL("fake-copilot.ts", import.meta.url), join(folder, "fake-copilot.ts"));
  writeFileSync(join(folder, "Dockerfile"), `FROM ${image}\n`);
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    writeFileSync(join(work, file), contents);
  }
  git(work, "add", ".");
  git(work, "commit", "-m", "Add dev container");
  const head = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");

  // Advance main independently so the base branch diverges from the pull request head.
  git(work, "checkout", "--quiet", "main");
  writeFileSync(join(work, "README.md"), "hi\nfrom main\n");
  git(work, "commit", "--quiet", "-am", "Advance main");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/main");
  const base = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "--quiet", "--detach", head);
  store.pr.headSha = head;
  store.pr.baseSha = base;
  store.diff = git(work, "diff", "--no-color", `${base}...${head}`);

  const { checkout, container, cleanup } = await projectWorkspace(new Checkout(work), head, base);
  t.after(async () => {
    await container.close();
    await cleanup();
    const ids = execFileSync("docker", ["ps", "-aq", "--filter", `label=${container.label}`]);
    assert.equal(ids.length, 0);
  });
  return { container, checkout, origin, store, cleanup };
}

for (const config of [{ image }, { build: { dockerfile: "Dockerfile" } }]) {
  test(`starts a clean ${config.image ? "image" : "Dockerfile"} workspace`, async (t) => {
    const { checkout, container, store } = await fixture(t, {
      ...config,
      postCreateCommand: "touch /tmp/ready",
    });
    await container.start(checkout, options);
    execFileSync("devcontainer", container.execArgs(["test", "-f", "/tmp/ready"]));
    assert.deepEqual(await checkout.check("test -e /tmp/ready"), { ok: true, output: "" });
    const diff = await checkout.check(`git diff --name-only ${store.pr.baseSha}...HEAD`);
    assert.equal(diff.ok, true);
    assert.match(diff.output, /^a\.ts$/m);
    assert.doesNotMatch(diff.output, /^README\.md$/m);
  });
}

test("rejects Compose before startup", async (t) => {
  const { checkout, container } = await fixture(t, {
    dockerComposeFile: "compose.yml",
    service: "app",
    workspaceFolder: "/app",
  });
  await assert.rejects(container.start(checkout, options), /Compose/);
});

test("removes a container even when setup fails before returning its ID", async (t) => {
  const { checkout, container } = await fixture(t, { image, postCreateCommand: "exit 17" });
  await assert.rejects(container.start(checkout, options), /postCreateCommand/);
});

test("cancelling a lifecycle command cleans up the running container", async (t) => {
  const { checkout, container } = await fixture(t, {
    image,
    postCreateCommand: "touch started && sleep 60",
  });
  const stop = new AbortController();
  const timer = setInterval(() => {
    if (existsSync(join(checkout.dir, "started"))) {
      stop.abort(new Error("cancelled during setup"));
    }
  }, 100);
  t.after(() => clearInterval(timer));
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)]);
  await assert.rejects(container.start(checkout, { ...options, signal }), /cancelled during setup/);
});

test("cancelling setup removes the container while failure status reporting is stalled", async (t) => {
  const { checkout, container, store } = await fixture(t, {
    image,
    postCreateCommand: "touch started && sleep 60",
  });
  const stop = new AbortController();
  const reviewer = new MemoryForge(store, "reviewer");
  const setStatus = reviewer.setStatus.bind(reviewer);
  let markStalled = () => {};
  let releaseStatus = () => {};
  const statusStalled = new Promise<void>((resolve) => (markStalled = resolve));
  const unblockStatus = new Promise<void>((resolve) => (releaseStatus = resolve));
  t.after(() => releaseStatus());
  reviewer.setStatus = async (sha, status) => {
    if (status.state === "error") {
      markStalled();
      await unblockStatus;
    }
    return setStatus(sha, status);
  };

  let settled = false;
  const run = deliberate({
    number: 7,
    checkout,
    usage: {},
    config: DEFAULTS,
    push: false,
    heavy: false,
    force: false,
    reviewer,
    fixer: new MemoryForge(store, "fixer"),
    agents: copilotAgents({ checkout, usage: {}, config: DEFAULTS }),
    prepareEnvironment: () => container.start(checkout, { ...options, signal: stop.signal }),
    signal: stop.signal,
    log: console.log,
  });
  run.then(
    () => (settled = true),
    () => (settled = true),
  );

  const ids = () =>
    execFileSync("docker", ["ps", "-aq", "--filter", `label=${container.label}`], {
      encoding: "utf8",
    }).trim();

  // Wait until the lifecycle command is running inside the container, then cancel.
  const startDeadline = Date.now() + 20_000;
  while (!existsSync(join(checkout.dir, "started"))) {
    assert.ok(Date.now() < startDeadline, "timed out waiting for postCreateCommand to start");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.notEqual(ids(), "", "expected a running container before cancellation");
  stop.abort(new Error("cancelled during setup"));

  // Cleanup must remove the container even while deliberate() is blocked on progress.failed().
  await statusStalled;
  const cleanDeadline = Date.now() + 10_000;
  while (ids() !== "") {
    assert.ok(Date.now() < cleanDeadline, "container was not removed while status write stalled");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(settled, false, "expected deliberate() to still be blocked on status write");

  releaseStatus();
  await assert.rejects(run, /cancelled during setup/);
});

test("setup cannot leave files for the fixer to commit", async (t) => {
  const { checkout, container } = await fixture(t, {
    image,
    postCreateCommand: "touch unexpected",
  });
  await assert.rejects(container.start(checkout, options), /clean checkout/);
});

test("resolves the shared Git root when workspaceFolder points to a subdirectory", async (t) => {
  const { checkout, container } = await fixture(t, {
    image,
    workspaceMount: "source=${localWorkspaceFolder},target=/src,type=bind",
    workspaceFolder: "/src/nested",
    onCreateCommand: "cp /src/.devcontainer/fake-copilot.ts /tmp/fixture-tool.ts",
  });
  await container.start(checkout, options);

  // Root and nested checks both resolve relative to the mounted Git root, not workspaceFolder.
  const rootCheck = await checkout.check("pwd && test -f a.ts");
  assert.deepEqual(rootCheck, { ok: true, output: "/src\n" });
  const nestedCheck = await checkout.check("pwd && test -f .autoreview.json", { cwd: "nested" });
  assert.deepEqual(nestedCheck, { ok: true, output: "/src/nested\n" });

  // Agents also run at the repository root and their edits are visible on the host.
  const script = join(container.tasks.host, "steps.json");
  const answer = { action: "fix", body: "Updated.", commit: "Update a.ts" };
  writeFileSync(
    script,
    JSON.stringify([{ write: { "a.ts": "edited\n" }, stdout: JSON.stringify(answer) }]),
  );
  const agents = copilotAgents({ checkout, config: DEFAULTS, usage: {} });
  assert.deepEqual(await agents.fix("Edit from root"), answer);
  const call = JSON.parse(readFileSync(`${script}.log`, "utf8"));
  assert.equal(call.cwd, "/src");
  assert.equal(readFileSync(join(checkout.dir, "a.ts"), "utf8"), "edited\n");
});

test("rejects a separate non-shared checkout at the same HEAD before any agent call", async (t) => {
  const { checkout, container } = await fixture(
    t,
    {
      build: { dockerfile: "Dockerfile.copy" },
      workspaceMount: "source=${localWorkspaceFolder},target=/host-repo,type=bind",
      workspaceFolder: "/copy",
      onCreateCommand: "cp -a /host-repo/. /copy",
    },
    { ".devcontainer/Dockerfile.copy": `FROM ${image}\nRUN mkdir -p /copy\n` },
  );
  await assert.rejects(container.start(checkout, options), /shared|bind mount/);
});

test("cleanup removes ignored nested directories created as root on a non-root host", async (t) => {
  const { checkout, container, cleanup } = await fixture(
    t,
    {
      image,
      postCreateCommand:
        'test "$(id -u)" = 0 && mkdir -p ignored/nested && touch ignored/nested/file ignored/nested/probe',
    },
    { ".gitignore": "ignored/\n" },
  );
  await container.start(checkout, options);
  const nested = join(checkout.dir, "ignored/nested");
  assert.ok(existsSync(join(nested, "file")));
  let hostDenied = false;
  try {
    unlinkSync(join(nested, "probe"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    assert.ok(code === "EACCES" || code === "EPERM", `unexpected unlink error: ${code}`);
    hostDenied = true;
  }
  if (hostDenied && process.getuid) {
    assert.notEqual(statSync(nested).uid, process.getuid());
  }
  await container.close();
  await cleanup();
  assert.ok(!existsSync(dirname(checkout.dir)));

  // Cleanup also removes root-owned directories left behind when setup fails mid-way
  const failed = await fixture(
    t,
    {
      image,
      postCreateCommand:
        'test "$(id -u)" = 0 && mkdir -p ignored/nested && touch ignored/nested/file && exit 17',
    },
    { ".gitignore": "ignored/\n" },
  );
  await assert.rejects(failed.container.start(failed.checkout, options), /postCreateCommand/);
  await failed.container.close();
  await failed.cleanup();
  assert.ok(!existsSync(dirname(failed.checkout.dir)));
});

for (const push of [true, false]) {
  test(`a fix, retry and verification share the environment (${push ? "push" : "dry run"})`, async (t) => {
    const { checkout, container, origin, store } = await fixture(t, { image });
    if (push) {
      store.liveDiff = async () => git(origin, "diff", "main...ferns");
    } else {
      followCheckout(store, checkout);
    }
    const config = parseConfig({ checks: ["test -f a.ts"], heavyChecks: ["false"] });
    const usage = {};
    const review = { summary: "Overflow", findings: [finding] };
    const fix = { action: "fix", body: "Guarded.", commit: "Guard" };
    const verify = {
      ...verdict("resolved")([key]),
      findings: [{ ...finding, line: 4, body: "Double check the guard." }],
    };
    const steps = [
      { stdout: JSON.stringify(review) },
      { write: { "a.ts": "broken", "nested/value": "guarded" }, stdout: JSON.stringify(fix) },
      { write: { "a.ts": "one\ntwo\nthree\nguarded\n" }, stdout: JSON.stringify(fix) },
      { stdout: JSON.stringify(verify) },
      { stdout: JSON.stringify({ action: "reply", body: "Checked." }) },
      { stdout: JSON.stringify(verdict("resolved")(["a.ts:+4"])) },
    ];
    const script = join(container.tasks.host, "steps.json");
    const result = await deliberate({
      number: 7,
      checkout,
      usage,
      config,
      push,
      heavy: false,
      force: false,
      reviewer: new MemoryForge(store, "reviewer"),
      fixer: new MemoryForge(store, "fixer"),
      agents: copilotAgents({ checkout, usage, config }),
      prepareEnvironment: async () => {
        await container.start(checkout, options);
        writeFileSync(script, JSON.stringify(steps));
      },
      log: console.log,
    });
    const updated = await checkout.head();
    assert.deepEqual(result.commits, [updated]);
    assert.equal(result.resolved, 2);
    const expected = push ? updated : store.pr.headSha;
    assert.equal(git(origin, "rev-parse", "ferns"), expected);
    assert.equal(readMarker(store.comments.at(-1)?.body ?? "")?.head, expected);

    const calls = readFileSync(`${script}.log`, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const sessions = calls.map(({ args }) => args[args.indexOf("--session-id") + 1]);
    assert.notEqual(sessions[0], sessions[1]);
    assert.deepEqual(sessions, [
      sessions[0],
      sessions[1],
      sessions[1],
      sessions[0],
      sessions[1],
      sessions[0],
    ]);
    assert.match(calls[2].task, /in nested.*fixture-tool\.ts --check/);
    assert.ok(calls[1].args.includes("shell(false)"));
  });
}

test("timeout recovery stops the guest fixer and leaves the next call usable", async (t) => {
  const { checkout, container, store } = await fixture(t, { image });
  store.pr.labels = ["autofix"];
  seedFinding(store);
  store.threads.push({ ...structuredClone(store.threads[0]), id: "3", line: 3, key: "a.ts:+3" });
  await container.start(checkout, options);
  const script = join(container.tasks.host, "steps.json");
  const answer = { action: "reply", body: "OK" };
  writeFileSync(
    script,
    JSON.stringify([
      { sleepMs: 60_000, write: { partial: "unfinished" } },
      { stdout: JSON.stringify({ action: "defer", body: "Needs input." }) },
      { stdout: JSON.stringify(answer) },
    ]),
  );
  const config = { ...DEFAULTS, agentTimeoutMinutes: 3 / 60 };
  const usage = {};
  const agents = copilotAgents({ checkout, config, usage });
  const result = await deliberate({
    number: 7,
    checkout,
    config,
    usage,
    agents,
    reviewer: new MemoryForge(store, "reviewer"),
    fixer: new MemoryForge(store, "fixer"),
    push: false,
    heavy: false,
    force: false,
    log: console.log,
  });

  assert.equal(result.deferred, 1);
  assert.deepEqual(store.threads.map(status), ["deferred", "verify"]);
  assert.equal(await checkout.dirty(), false);
  const processes = await checkout.check("ps -eo args");
  assert.ok(processes.ok);
  assert.doesNotMatch(processes.output, /fixture-tool\.ts/);
});

test("only agents get the dedicated token and can read their task files", async (t) => {
  const { checkout, container } = await fixture(t, {
    image,
    postCreateCommand: 'test -z "$COPILOT_GITHUB_TOKEN$GITHUB_TOKEN"',
  });
  await container.start(checkout, options);
  const script = join(container.tasks.host, "steps.json");
  const answer = { action: "reply", body: "OK" };
  writeFileSync(script, JSON.stringify([{ stdout: JSON.stringify(answer) }]));
  const agents = copilotAgents({ checkout, config: DEFAULTS, usage: {} });
  assert.deepEqual(await agents.fix("Read the task"), answer);
  const call = JSON.parse(readFileSync(`${script}.log`, "utf8"));
  assert.equal(call.task, "Read the task");
  assert.ok(!call.args.join(" ").includes("synthetic-copilot"));
  assert.deepEqual(await checkout.check('test -z "$GITHUB_TOKEN$COPILOT_GITHUB_TOKEN"'), {
    ok: true,
    output: "",
  });
});

test("exec keeps the startup devcontainer definition when the checkout config is edited, invalidated or renamed", async (t) => {
  const { checkout, container } = await fixture(t, {
    image,
    remoteEnv: {
      FAKE_COPILOT: "/tmp/autoreview/steps.json",
      STARTUP_ENV: "from-head",
    },
  });
  await container.start(checkout, options);
  const configPath = join(checkout.dir, ".devcontainer/devcontainer.json");
  const snapshotPath = join(dirname(checkout.dir), "devcontainer.json");
  assert.ok(existsSync(snapshotPath));

  const checkEnv = async () => {
    const result = await checkout.check('printf "%s" "$STARTUP_ENV"');
    assert.equal(result.ok, true);
    assert.equal(result.output, "from-head");
  };

  await checkEnv();

  // Editing remoteEnv in the live checkout must not change exec's environment.
  writeFileSync(
    configPath,
    JSON.stringify({
      image,
      remoteEnv: { FAKE_COPILOT: "/tmp/autoreview/steps.json", STARTUP_ENV: "mutated" },
    }),
  );
  await checkEnv();

  // Temporarily invalidating devcontainer.json must not break checks or fixer retries.
  writeFileSync(configPath, "{ invalid json");
  await checkEnv();

  // Renaming devcontainer.json away must not break checks or agent calls either.
  renameSync(configPath, join(checkout.dir, ".devcontainer/devcontainer.json.bak"));
  await checkEnv();

  const script = join(container.tasks.host, "steps.json");
  const answer = { action: "reply", body: "Retry succeeded" };
  writeFileSync(script, JSON.stringify([{ stdout: JSON.stringify(answer) }]));
  const agents = copilotAgents({ checkout, config: DEFAULTS, usage: {} });
  assert.deepEqual(await agents.fix("Retry after config edit"), answer);

  await container.close();
  assert.ok(!existsSync(snapshotPath));
});

test("cancelling a check and removing its environment leaves a concurrent run intact", async (t) => {
  const first = await fixture(t, { image });
  const second = await fixture(t, { image });
  const stop = new AbortController();
  await Promise.all([
    first.container.start(first.checkout, { ...options, signal: stop.signal }),
    second.container.start(second.checkout, options),
  ]);
  const timer = setInterval(() => {
    if (existsSync(join(first.checkout.dir, "started"))) {
      stop.abort(new Error("cancelled check"));
    }
  }, 100);
  t.after(() => clearInterval(timer));
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)]);
  await assert.rejects(
    first.checkout.check("touch started && sleep 60", { signal }),
    /cancelled check/,
  );
  await first.container.close();
  assert.deepEqual(await second.checkout.check("test ! -e started"), { ok: true, output: "" });
});

test("a work deadline cleans up a nested root-owned directory and checkpoints earlier pushes", async (t) => {
  const { checkout, container, origin, store } = await fixture(t, { image });
  const deadline = new AbortController();
  const config = parseConfig({ checks: ["test -f a.ts"] });
  const usage = {};
  const review = {
    summary: "Two problems.",
    findings: [finding, { ...finding, line: 1, body: "Check the signature." }],
  };
  const firstFix = { key: "T1", action: "fix", body: "Guarded.", commit: "Guard" };
  const script = join(container.tasks.host, "steps.json");
  const steps = [
    { stdout: JSON.stringify(review) },
    {
      write: { "a.ts": "export function grow(n) {\n  return n * 3;\n}\n" },
      stdout: JSON.stringify(firstFix),
    },
    {
      write: { "untracked/nested/file": "partial\n", "untracked/nested/probe": "root\n" },
      sleepMs: 60_000,
    },
  ];
  const nested = join(checkout.dir, "untracked/nested");
  const timer = setInterval(() => {
    if (!existsSync(join(nested, "probe"))) {
      return;
    }
    clearInterval(timer);
    if (process.getuid && process.getuid() !== 0) {
      assert.throws(() => unlinkSync(join(nested, "probe")), { code: /^(EACCES|EPERM)$/ });
      assert.notEqual(statSync(nested).uid, process.getuid());
    }
    deadline.abort(new Error("work deadline reached"));
  }, 100);
  t.after(() => clearInterval(timer));

  const result = await deliberate({
    number: 7,
    checkout,
    usage,
    config,
    push: true,
    heavy: false,
    force: false,
    reviewer: new MemoryForge(store, "reviewer"),
    fixer: new MemoryForge(store, "fixer"),
    agents: copilotAgents({ checkout, usage, config, signal: deadline.signal }),
    prepareEnvironment: async () => {
      await container.start(checkout, { ...options, signal: deadline.signal });
      writeFileSync(script, JSON.stringify(steps));
    },
    workSignal: deadline.signal,
    log: console.log,
  });

  const pushed = git(origin, "rev-parse", "ferns");
  assert.ok(result.paused);
  assert.deepEqual(result.commits, [pushed]);
  assert.notEqual(pushed, store.pr.headSha);
  assert.equal(readMarker(store.comments.at(-1)?.body ?? "")?.kind, "checkpoint");
  assert.equal(store.statuses?.[pushed].state, "pending");
  assert.ok(!existsSync(dirname(checkout.dir)));
  const ids = execFileSync("docker", ["ps", "-aq", "--filter", `label=${container.label}`]);
  assert.equal(ids.length, 0);
});
