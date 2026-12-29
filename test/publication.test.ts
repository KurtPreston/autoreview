/** Observe the bare origin and thread markers while a round is still in progress. */
import "./scratch.ts";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { AgentTimeoutError } from "../src/agent.ts";
import { copilotAgents } from "../src/agents.ts";
import { DEFAULTS } from "../src/config.ts";
import { Checkout, seedCheckout } from "../src/git.ts";
import { deliberate, status } from "../src/loop.ts";
import { readMarker } from "../src/markers.ts";
import { MemoryForge } from "../src/memory.ts";
import { HostExecution, listProcesses } from "../src/processes.ts";
import { Progress } from "../src/progress.ts";
import { ownPush } from "../src/trigger.ts";
import { finding, fix, git, key, reply, running, seedFinding, setup, verdict } from "./harness.ts";

const FAKE = new URL("./fake-copilot.ts", import.meta.url).pathname;

const review = {
  summary: "Two problems.",
  findings: [finding, { ...finding, line: 1, body: "Document the limit." }],
};
const guard = fix("Math.min(n * 2, 100)");

test("each fix and reply lands before the next call, then verification sees both fixes", async (t) => {
  const pushes = t.mock.method(Checkout.prototype, "push");
  const { store, origin, work, calls, run } = setup({
    review: [review],
    fix: [
      guard,
      (dir) => {
        const first = git(origin, "rev-parse", "ferns");
        assert.notEqual(first, store.pr.headSha);
        assert.equal(first, git(dir, "rev-parse", "HEAD"));
        assert.match(git(origin, "show", "ferns:a.ts"), /Math\.min/);
        assert.ok(store.threads[0].comments[1].body.includes(`fixed in ${first.slice(0, 7)}`));
        assert.equal(store.statuses?.[first].description, "Round 1: fixing thread 2 of 2");
        assert.equal(calls.verify, 0);

        writeFileSync(join(dir, "README.md"), "Growth is capped at 100.\n");
        return { action: "fix", body: "Documented it.", commit: "Document the limit" };
      },
    ],
    verify: [
      (keys, task) => {
        const last = git(origin, "rev-parse", "ferns");
        assert.ok(store.threads[1].comments[1].body.includes(`fixed in ${last.slice(0, 7)}`));
        assert.equal(store.statuses?.[last].description, "Round 1: verifying answers");
        assert.deepEqual(keys, [key, "a.ts:+1"]);
        assert.match(task, /\+  return Math\.min/);
        assert.match(task, /\+Growth is capped at 100/);
        return verdict("resolved")(keys);
      },
    ],
  });

  // The pending status moves before the corresponding reply, not just before the next call.
  const published: string[] = [];
  store.onWrite = (author, action) => {
    if (author === "fixer-bot" && action.startsWith("reply ")) {
      const head = git(origin, "rev-parse", "ferns");
      const previous = published.at(-1) ?? store.pr.headSha;
      assert.equal(store.statuses?.[previous].state, "success");
      assert.equal(store.statuses?.[previous].description, `Superseded by ${head.slice(0, 7)}`);
      published.push(head);
      assert.equal(store.statuses?.[head].state, "pending");
      assert.equal(
        store.statuses?.[head].description,
        `Round 1: pushed fix for thread ${published.length} of 2`,
      );
    }
  };
  const outcome = await run();
  assert.equal(calls.verify, 1);
  assert.equal(pushes.mock.callCount(), 2);
  assert.deepEqual(published, [
    git(origin, "rev-parse", "ferns^"),
    git(origin, "rev-parse", "ferns"),
  ]);
  assert.deepEqual(outcome.commits, published);
  for (const sha of [store.pr.headSha, ...published]) {
    assert.equal(store.statuses?.[sha].state, "success");
  }
  assert.equal(store.statuses?.[published[1]].description, "Done: 2 resolved, 0 for the author");
  assert.equal(readMarker(store.comments.at(-1)?.body ?? "")?.head, published[1]);
  for (const sha of published) {
    assert.equal(await ownPush(new Checkout(work), sha, { event: "synchronize", sha }), true);
  }
});

test("a delayed update on the same commit can't outlast its supersession", async () => {
  const { store } = setup({});
  const forge = new MemoryForge(store, "reviewer-bot");
  const first = store.pr.headSha;
  const progress = new Progress({ forge, sha: first, log: () => {} });
  const writes: string[] = [];
  store.onWrite = (_, action, detail) => writes.push(`${action} ${detail}`);

  // Hold the first update until both the push and cancellation have started.
  let release = () => {};
  const delayed = new Promise<void>((resolve) => (release = resolve));
  const setStatus = forge.setStatus.bind(forge);
  forge.setStatus = async (sha, status) => {
    if (status.description === "Reviewing") {
      await delayed;
    }
    await setStatus(sha, status);
  };
  const reviewing = progress.working("Reviewing");
  await progress.working("Fixing", first);
  assert.deepEqual(writes, [`status ${first.slice(0, 7)} pending: Fixing`]);

  const next = "abc123456";
  const pushed = progress.working("Pushed fix", next);
  const stopped = progress.failed("Stopped");
  release();
  await Promise.all([reviewing, pushed, stopped]);
  assert.equal(store.statuses?.[first].state, "success");
  assert.equal(store.statuses?.[first].description, "Superseded by abc1234");
  assert.equal(store.statuses?.[next].state, "error");
  assert.equal(store.statuses?.[next].description, "Stopped");
});

test("a late pending write cannot overwrite a completed red review", async () => {
  const { store } = setup({});
  const forge = new MemoryForge(store, "reviewer");
  const sha = store.pr.headSha;
  const progress = new Progress({ forge, sha, log: () => {} });
  let release = () => {};
  const delayed = new Promise<void>((resolve) => (release = resolve));
  const write = forge.setStatus.bind(forge);
  forge.setStatus = async (head, status) => {
    if (status.state === "pending") {
      await delayed;
    }
    await write(head, status);
  };
  const pending = progress.working("Reviewing");
  const done = progress.done("failure", "One for the author");
  assert.equal(store.statuses?.[sha].state, "failure");
  release();
  await Promise.all([pending, done]);
  assert.equal(store.statuses?.[sha].state, "failure");
});

test("a denied red status logs the permission error without failing the run", async () => {
  const { store } = setup({});
  const forge = new MemoryForge(store, "reviewer");
  const messages: string[] = [];
  const progress = new Progress({
    forge,
    sha: store.pr.headSha,
    log: (line) => messages.push(line),
  });
  forge.setStatus = async () => {
    throw new Error("403: statuses: write required");
  };
  await progress.done("failure", "One for the author");
  assert.match(
    messages.join("\n"),
    /couldn't set the commit status: 403: statuses: write required/,
  );
});

test("a stalled supersession on the previous head doesn't block cancellation on the new head", async () => {
  const { store } = setup({});
  const forge = new MemoryForge(store, "reviewer-bot");
  const first = store.pr.headSha;
  const next = "abc123456";
  const progress = new Progress({ forge, sha: first, log: () => {} });
  const writes: string[] = [];
  store.onWrite = (_, action, detail) => writes.push(`${action} ${detail}`);

  let releaseSupersession = () => {};
  const stalledSupersession = new Promise<void>((resolve) => (releaseSupersession = resolve));
  let releasePending = () => {};
  const delayedPending = new Promise<void>((resolve) => (releasePending = resolve));
  const setStatus = forge.setStatus.bind(forge);
  forge.setStatus = async (sha, status) => {
    if (sha === first && status.description.startsWith("Superseded by ")) {
      await stalledSupersession;
    } else if (sha === next && status.state === "pending") {
      await delayedPending;
    }
    await setStatus(sha, status);
  };

  const pushed = progress.working("Pushed fix", next);
  const stopped = progress.failed("Stopped");
  assert.equal(store.statuses?.[next].state, "error");

  // Release the new head's pending write while the previous head's supersession stays open.
  releasePending();
  await stopped;
  assert.ok(!(first in (store.statuses ?? {})));
  assert.equal(store.statuses?.[next].state, "error");
  assert.equal(store.statuses?.[next].description, "Stopped");
  assert.deepEqual(writes, [
    `status ${next.slice(0, 7)} error: Stopped`,
    `status ${next.slice(0, 7)} pending: Pushed fix`,
    `status ${next.slice(0, 7)} error: Stopped`,
  ]);

  releaseSupersession();
  await pushed;
  assert.equal(store.statuses?.[first].state, "success");
  assert.equal(store.statuses?.[first].description, "Superseded by abc1234");
  assert.equal(store.statuses?.[next].state, "error");
  assert.equal(store.statuses?.[next].description, "Stopped");
});

test("publishing a fix writes pending status on the pushed commit even while superseding the previous head stalls", async (t) => {
  const { store, origin, work } = setup({});
  const first = store.pr.headSha;
  const reviewer = new MemoryForge(store, "reviewer-bot");
  const fixer = new MemoryForge(store, "fixer-bot");

  let releaseSupersession!: () => void;
  const stalledSupersession = new Promise<void>((resolve) => {
    releaseSupersession = resolve;
  });
  let markSupersededStarted!: () => void;
  const supersededStarted = new Promise<void>((resolve) => {
    markSupersededStarted = resolve;
  });
  let markNewPendingWritten!: () => void;
  const newPendingWritten = new Promise<void>((resolve) => {
    markNewPendingWritten = resolve;
  });

  const setStatus = reviewer.setStatus.bind(reviewer);
  reviewer.setStatus = async (sha, status) => {
    if (sha === first && status.description.startsWith("Superseded by ")) {
      markSupersededStarted();
      await stalledSupersession;
    }
    await setStatus(sha, status);
    if (sha !== first && status.state === "pending") {
      markNewPendingWritten();
    }
  };

  const checkout = new Checkout(work);
  t.after(() => checkout.close());
  const runPromise = deliberate({
    number: 7,
    config: { ...DEFAULTS, checks: ["true"] },
    checkout,
    reviewer,
    fixer,
    agents: {
      review: async () => ({ summary: "One problem.", findings: [finding] }),
      fix: async () => guard(checkout.dir),
      verify: async (_task, keys) => verdict("resolved")(keys),
    },
    usage: {},
    push: true,
    heavy: false,
    force: false,
    log: () => {},
  });

  // Both the supersession start and the new commit's pending write happen while supersession stalls.
  await Promise.all([supersededStarted, newPendingWritten]);
  const pushed = git(origin, "rev-parse", "ferns");
  assert.notEqual(pushed, first);
  assert.equal(store.statuses?.[first].state, "pending");
  assert.equal(store.statuses?.[pushed].state, "pending");
  assert.equal(store.statuses?.[pushed].description, "Round 1: pushed fix for thread 1 of 1");

  releaseSupersession();
  const outcome = await runPromise;
  assert.deepEqual(outcome.commits, [pushed]);
  assert.equal(store.statuses?.[first].state, "success");
  assert.equal(store.statuses?.[first].description, `Superseded by ${pushed.slice(0, 7)}`);
  assert.equal(store.statuses?.[pushed].state, "success");
});

test("replies, deferrals and empty fixes are immediate and need no pushes", async (t) => {
  const pushes = t.mock.method(Checkout.prototype, "push");
  const { store, run } = setup({
    review: [{ ...review, findings: [...review.findings, { ...finding, line: 3 }] }],
    fix: [
      reply,
      () => {
        assert.equal(status(store.threads[0]), "verify");
        return { action: "defer", body: "This needs the author." };
      },
      () => {
        assert.equal(status(store.threads[1]), "deferred");
        return { action: "fix", body: "Already fixed.", commit: "No change" };
      },
    ],
    verify: [verdict("resolved")],
  });
  const outcome = await run();
  assert.equal(readMarker(store.threads[2].comments[1].body)?.value, "reply");
  assert.equal(outcome.deferred, 1);
  assert.deepEqual(outcome.commits, []);
  assert.equal(pushes.mock.callCount(), 0);
});

test("a second timeout defers only the designated thread and keeps partial edits out of the next push", async () => {
  const { store, origin, run } = setup({
    review: [{ ...review, findings: [...review.findings, { ...finding, line: 3 }] }],
    fix: [
      guard,
      (dir) => {
        writeFileSync(join(dir, "a.ts"), "partial");
        writeFileSync(join(dir, "unfinished"), "partial");
        throw new AgentTimeoutError("fixer: timed out after 1800s");
      },
      (dir, task) => {
        assert.match(task, /Answer only T2/);
        assert.match(task, /### T3/);
        assert.equal(git(dir, "status", "--porcelain"), "");
        throw new AgentTimeoutError("fixer: timed out after 1800s");
      },
      (dir) => {
        assert.equal(status(store.threads[1]), "deferred");
        assert.equal(git(dir, "status", "--porcelain"), "");
        assert.match(git(dir, "show", "HEAD:a.ts"), /Math\.min/);
        writeFileSync(join(dir, "README.md"), "Updated.\n");
        return { action: "fix", body: "Updated.", commit: "Update docs" };
      },
    ],
    verify: [
      (keys) => {
        assert.deepEqual(keys, [key, "a.ts:+3"]);
        return verdict("resolved")(keys);
      },
    ],
  });
  const outcome = await run();
  assert.match(store.threads[1].comments[1].body, /timed out after 30 minutes/);
  assert.equal(outcome.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.deepEqual(outcome.commits, [
    git(origin, "rev-parse", "ferns^"),
    git(origin, "rev-parse", "ferns"),
  ]);
});

test("a timeout that advances HEAD stops recovery before any later push", async (t) => {
  const pushes = t.mock.method(Checkout.prototype, "push");

  // Against the original PR head (no prior fix commits)
  const firstRun = setup({
    review: [review],
    fix: [
      (dir) => {
        writeFileSync(join(dir, "bump.txt"), "1.0.1\n");
        git(dir, "add", "bump.txt");
        git(dir, "commit", "--quiet", "-m", "Implicit version bump");
        throw new AgentTimeoutError("fixer: timed out after 1800s");
      },
      (dir) => {
        writeFileSync(join(dir, "README.md"), "Updated.\n");
        return { action: "fix", body: "Updated.", commit: "Update docs" };
      },
    ],
    verify: [verdict("resolved")],
  });
  await assert.rejects(firstRun.run(), /checkout HEAD moved after thread 1 of 2 timed out/);
  assert.equal(firstRun.calls.fix, 1);
  assert.equal(firstRun.calls.verify, 0);
  assert.equal(pushes.mock.callCount(), 0);
  assert.equal(git(firstRun.origin, "rev-parse", "ferns"), firstRun.store.pr.headSha);
  assert.deepEqual(firstRun.store.threads.map(status), ["fix", "fix"]);

  // Against the last accepted commit after an earlier fix pushed
  const secondRun = setup({
    review: [{ ...review, findings: [...review.findings, { ...finding, line: 3 }] }],
    fix: [
      guard,
      (dir) => {
        writeFileSync(join(dir, "bump.txt"), "1.0.1\n");
        git(dir, "add", "bump.txt");
        git(dir, "commit", "--quiet", "-m", "Implicit version bump");
        throw new AgentTimeoutError("fixer: timed out after 1800s");
      },
      (dir) => {
        writeFileSync(join(dir, "README.md"), "Updated.\n");
        return { action: "fix", body: "Updated.", commit: "Update docs" };
      },
    ],
    verify: [verdict("resolved")],
  });
  await assert.rejects(secondRun.run(), /checkout HEAD moved after thread 2 of 3 timed out/);
  assert.equal(secondRun.calls.fix, 2);
  assert.equal(secondRun.calls.verify, 0);
  assert.equal(pushes.mock.callCount(), 1);
  const published = git(secondRun.origin, "rev-parse", "ferns");
  assert.notEqual(published, secondRun.store.pr.headSha);
  assert.equal(git(secondRun.origin, "show", "--name-only", "--format=", "ferns"), "a.ts");
  assert.equal(secondRun.store.statuses?.[published].state, "error");
  assert.deepEqual(secondRun.store.threads.map(status), ["verify", "fix", "fix"]);
});

test("a timeout retrying failed checks discards the original fix too", async () => {
  const { store, run, work } = setup(
    {
      review: [review],
      fix: [
        guard,
        (_, task) => {
          assert.match(task, /Your fix failed the checks/);
          throw new AgentTimeoutError("fixer: timed out after 60s");
        },
        reply,
      ],
      verify: [verdict("resolved")],
    },
    { config: { checks: ["false"], agentTimeoutMinutes: 1 } },
  );
  const outcome = await run();
  assert.deepEqual(outcome.commits, []);
  assert.deepEqual(store.threads.map(status), ["deferred", "resolved"]);
  assert.match(store.threads[0].comments[1].body, /timed out after 1 minute\./);
  assert.equal(git(work, "status", "--porcelain"), "");
});

test("host timeout recovery stops a detached child before the next thread commits", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "autoreview-detached-"));
  const script = join(scratch, "steps.json");
  const pidFile = join(scratch, "detached.pid");
  const previousBin = process.env.AUTOREVIEW_COPILOT;
  const previousScript = process.env.FAKE_COPILOT;
  process.env.AUTOREVIEW_COPILOT = FAKE;
  process.env.FAKE_COPILOT = script;
  t.after(() => {
    if (previousBin === undefined) {
      delete process.env.AUTOREVIEW_COPILOT;
    } else {
      process.env.AUTOREVIEW_COPILOT = previousBin;
    }
    if (previousScript === undefined) {
      delete process.env.FAKE_COPILOT;
    } else {
      process.env.FAKE_COPILOT = previousScript;
    }
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already stopped by host recovery
        }
      }
    }
  });

  writeFileSync(
    script,
    JSON.stringify([
      { stdout: JSON.stringify(review) },
      {
        sleepMs: 60_000,
        write: { partial: "unfinished" },
        detachedWrite: {
          delayMs: 1300,
          files: { "leaked.txt": "written after timeout\n" },
          pidFile,
          doubleFork: true,
          clearEnv: true,
          inheritStdio: true,
        },
      },
      {
        stdout: JSON.stringify({ action: "defer", body: "Needs input." }),
      },
      {
        sleepMs: 600,
        write: { "README.md": "Growth is capped at 100.\n" },
        stdout: JSON.stringify({
          action: "fix",
          body: "Documented it.",
          commit: "Document the limit",
        }),
      },
      { stdout: JSON.stringify(verdict("resolved")(["a.ts:+1"])) },
    ]),
  );

  const { store, origin, work } = setup({});
  const execution = new HostExecution();
  const checkout = new Checkout(work, execution);
  t.after(() => checkout.close());
  const config = { ...DEFAULTS, checks: ["true"], agentTimeoutMinutes: 1 / 60 };
  const usage = {};
  const outcome = await deliberate({
    number: 7,
    config,
    checkout,
    reviewer: new MemoryForge(store, "reviewer-bot"),
    fixer: new MemoryForge(store, "fixer-bot"),
    agents: copilotAgents({ config, checkout, usage }),
    usage,
    push: true,
    heavy: false,
    force: false,
    log: () => {},
  });

  assert.equal(existsSync(pidFile), true, "detached child never started");
  const detachedPid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(detachedPid) && detachedPid > 0);
  if (execution.contained) {
    assert.equal(running(detachedPid), false);
    assert.equal(checkout.dir, work);
    assert.equal(existsSync(join(work, "leaked.txt")), false);
  } else {
    assert.notEqual(checkout.dir, work);
  }
  assert.equal(outcome.deferred, 1);
  assert.equal(outcome.resolved, 1);
  assert.deepEqual(store.threads.map(status), ["deferred", "resolved"]);
  assert.equal(existsSync(join(checkout.dir, "partial")), false);
  assert.equal(existsSync(join(checkout.dir, "leaked.txt")), false);
  assert.equal(git(checkout.dir, "status", "--porcelain"), "");
  assert.equal(git(origin, "show", "--name-only", "--format=", "ferns"), "README.md");
});

test("without OS containment, timeout recovery isolates the checkout so an escaped worker cannot pollute the next fix", async (t) => {
  const previousBin = process.env.AUTOREVIEW_COPILOT;
  const previousScript = process.env.FAKE_COPILOT;
  const previousWorkspace = process.env.GITHUB_WORKSPACE;
  const fakeDir = mkdtempSync(join(tmpdir(), "autoreview-isolated-timeout-"));
  const script = join(fakeDir, "steps.json");
  const pidFile = join(fakeDir, "detached.pid");
  process.env.AUTOREVIEW_COPILOT = FAKE;
  process.env.FAKE_COPILOT = script;
  t.after(() => {
    if (previousBin === undefined) {
      delete process.env.AUTOREVIEW_COPILOT;
    } else {
      process.env.AUTOREVIEW_COPILOT = previousBin;
    }
    if (previousScript === undefined) {
      delete process.env.FAKE_COPILOT;
    } else {
      process.env.FAKE_COPILOT = previousScript;
    }
    if (previousWorkspace === undefined) {
      delete process.env.GITHUB_WORKSPACE;
    } else {
      process.env.GITHUB_WORKSPACE = previousWorkspace;
    }
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited
        }
      }
    }
  });

  writeFileSync(
    script,
    JSON.stringify([
      { stdout: JSON.stringify(review) },
      {
        sleepMs: 60_000,
        write: { partial: "unfinished" },
        detachedWrite: {
          delayMs: 1200,
          files: { "leaked.txt": "written after timeout\n" },
          pidFile,
          doubleFork: true,
          clearEnv: true,
        },
      },
      {
        stdout: JSON.stringify({ action: "defer", body: "Needs input." }),
      },
      {
        sleepMs: 800,
        write: { "README.md": "Growth is capped at 100.\n" },
        stdout: JSON.stringify({
          action: "fix",
          body: "Documented it.",
          commit: "Document the limit",
        }),
      },
      { stdout: JSON.stringify(verdict("resolved")(["a.ts:+1"])) },
    ]),
  );

  const { store, origin, work } = setup({});
  process.env.GITHUB_WORKSPACE = work;
  const checkout = new Checkout(work, new HostExecution({ containment: "none" }));
  t.after(() => checkout.close());
  const config = {
    ...DEFAULTS,
    checks: ['cd "$GITHUB_WORKSPACE" && grep -q "capped at 100" README.md && test ! -e leaked.txt'],
    agentTimeoutMinutes: 1 / 60,
  };
  const usage = {};
  const outcome = await deliberate({
    number: 7,
    config,
    checkout,
    reviewer: new MemoryForge(store, "reviewer-bot"),
    fixer: new MemoryForge(store, "fixer-bot"),
    agents: copilotAgents({ config, checkout, usage }),
    usage,
    push: true,
    heavy: false,
    force: false,
    log: () => {},
  });

  const isolatedDir = checkout.dir;
  assert.notEqual(isolatedDir, work);
  const calls = readFileSync(`${script}.log`, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { cwd: string; workspace?: string; task: string });
  assert.deepEqual(
    calls.map((entry) => entry.workspace),
    [work, work, isolatedDir, isolatedDir, isolatedDir],
  );
  assert.doesNotMatch(calls[1].task, /fresh standalone checkout/);
  assert.match(calls[2].task, /fresh standalone checkout without gitignored workflow setup/);
  // The escaped double-forked, env-cleared worker wrote to the abandoned checkout only.
  assert.equal(existsSync(join(work, "leaked.txt")), true);
  assert.equal(existsSync(join(isolatedDir, "leaked.txt")), false);
  assert.equal(outcome.deferred, 1);
  assert.equal(outcome.resolved, 1);
  assert.deepEqual(store.threads.map(status), ["deferred", "resolved"]);
  assert.equal(git(isolatedDir, "status", "--porcelain"), "");
  assert.equal(git(origin, "show", "--name-only", "--format=", "ferns"), "README.md");

  await checkout.close();
  assert.equal(checkout.dir, work);
  assert.equal(existsSync(isolatedDir), false);
});

test("after uncontained checkout isolation, subsequent fixers are told about the reset so checks depending on workflow setup can pass", async (t) => {
  const { store, origin, work } = setup({});
  // Commit a .gitignore for workflow-installed tools and install one in the starting checkout.
  writeFileSync(join(work, ".gitignore"), "node_modules/\n");
  git(work, "add", ".gitignore");
  git(work, "commit", "--quiet", "-m", "Ignore dependencies");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  const head = git(work, "rev-parse", "HEAD");
  store.pr.headSha = head;
  store.diff = git(work, "diff", "main..ferns");

  const installTool = (dir: string) => {
    const binDir = join(dir, "node_modules", ".bin");
    mkdirSync(binDir, { recursive: true });
    const tool = join(binDir, "check-tool");
    writeFileSync(tool, '#!/bin/sh\ngrep -q "capped at 100" README.md\n');
    chmodSync(tool, 0o755);
  };
  installTool(work);

  const execution = new HostExecution({ containment: "none" });
  execution.recoverAfterTimeout = async () => false;
  const checkout = new Checkout(work, execution);
  t.after(() => checkout.close());

  let fixCalls = 0;
  const config = { ...DEFAULTS, checks: ["./node_modules/.bin/check-tool"] };
  const outcome = await deliberate({
    number: 7,
    config,
    checkout,
    reviewer: new MemoryForge(store, "reviewer-bot"),
    fixer: new MemoryForge(store, "fixer-bot"),
    agents: {
      review: async () => review,
      fix: async (task) => {
        fixCalls++;
        if (fixCalls === 1) {
          assert.doesNotMatch(task, /fresh standalone checkout/);
          throw new AgentTimeoutError("fixer: timed out after 1800s");
        }
        if (fixCalls === 2) {
          assert.match(task, /Answer only T1/);
          return { action: "defer", body: "Needs input." };
        }
        if (fixCalls === 3) {
          assert.match(task, /fresh standalone checkout without gitignored workflow setup/);
          // Isolation dropped the gitignored tool from the new checkout without touching `work`.
          assert.equal(existsSync(join(checkout.dir, "node_modules", ".bin", "check-tool")), false);
          assert.equal(existsSync(join(work, "node_modules", ".bin", "check-tool")), true);
          // Seeing the reset notice, the fixer restores prerequisites in the isolated checkout.
          installTool(checkout.dir);
          writeFileSync(join(checkout.dir, "README.md"), "Growth is capped at 100.\n");
          return { action: "fix", body: "Documented it.", commit: "Document the limit" };
        }
        // Later CI fix calls in the same isolated run also receive the reset notice.
        assert.match(task, /fresh standalone checkout without gitignored workflow setup/);
        return { action: "reply", body: "Already covered by the pushed fix." };
      },
      verify: async (_task, keys) => {
        store.failedChecks = { [await checkout.head()]: [{ name: "Checks / lint" }] };
        return verdict("resolved")(keys);
      },
    },
    usage: {},
    push: true,
    heavy: false,
    force: false,
    log: () => {},
  });

  assert.equal(fixCalls, 4);
  assert.equal(checkout.isolated, true);
  assert.equal(outcome.deferred, 1);
  assert.equal(outcome.resolved, 1);
  assert.equal(git(origin, "show", "--name-only", "--format=", "ferns"), "README.md");
  assert.equal(git(checkout.dir, "status", "--porcelain"), "");
});

test("cancellation during in-flight checkout isolation cleans up the temporary root and never switches dir after close", async (t) => {
  const { store, work } = setup({});
  let isolatedRoot = "";
  let seedSignal: AbortSignal | undefined;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let releaseSeed!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseSeed = resolve;
  });

  const execution = new HostExecution({ containment: "none" });
  execution.recoverAfterTimeout = async () => false;
  const checkout = new Checkout(work, execution, {
    seed: async (source, target, options) => {
      await seedCheckout(source, target, { head: options.head, extra: options.extra });
      isolatedRoot = dirname(target.dir);
      seedSignal = options.signal;
      markStarted();
      // Hold seeding open across deliberate()'s stop grace period and close().
      await gate;
    },
  });
  t.after(() => {
    releaseSeed();
    return checkout.close();
  });

  const stop = new AbortController();
  const runPromise = deliberate({
    number: 7,
    config: DEFAULTS,
    checkout,
    reviewer: new MemoryForge(store, "reviewer-bot"),
    fixer: new MemoryForge(store, "fixer-bot"),
    agents: {
      review: async () => review,
      fix: async () => {
        throw new AgentTimeoutError("fixer: timed out after 1800s");
      },
      verify: async (_task, keys) => verdict("resolved")(keys),
    },
    usage: {},
    push: true,
    heavy: false,
    force: false,
    signal: stop.signal,
    stopGraceMs: 20,
    log: () => {},
  });

  await started;
  assert.equal(existsSync(join(isolatedRoot, "repo", ".git")), true);
  stop.abort(new Error("cancelled by SIGTERM"));

  // deliberate() exhausts stopGraceMs while seeding is still open.
  await assert.rejects(runPromise, /cancelled by SIGTERM/);
  assert.equal(seedSignal?.aborted, true);

  // close() coordinates with the still-running isolation, deletes the root, and prevents dir switch.
  let closed = false;
  const closing = checkout.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(closed, false);
  releaseSeed();
  await closing;

  assert.equal(existsSync(isolatedRoot), false);
  assert.equal(checkout.dir, work);
  assert.equal(checkout.isolated, false);
  assert.equal(checkout.env({ GITHUB_WORKSPACE: work }).GITHUB_WORKSPACE, work);
});

test("a descendant snapshot failure during timeout recovery stops the run without deferring or continuing", async (t) => {
  const previousBin = process.env.AUTOREVIEW_COPILOT;
  const previousScript = process.env.FAKE_COPILOT;
  const fakeDir = mkdtempSync(join(tmpdir(), "autoreview-capture-failure-"));
  const script = join(fakeDir, "steps.json");
  const pidFile = join(fakeDir, "detached.pid");
  process.env.AUTOREVIEW_COPILOT = FAKE;
  process.env.FAKE_COPILOT = script;
  t.after(() => {
    if (previousBin === undefined) {
      delete process.env.AUTOREVIEW_COPILOT;
    } else {
      process.env.AUTOREVIEW_COPILOT = previousBin;
    }
    if (previousScript === undefined) {
      delete process.env.FAKE_COPILOT;
    } else {
      process.env.FAKE_COPILOT = previousScript;
    }
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited
        }
      }
    }
  });

  writeFileSync(
    script,
    JSON.stringify([
      { stdout: JSON.stringify(review) },
      {
        sleepMs: 60_000,
        write: { partial: "unfinished" },
        detachedWrite: {
          delayMs: 10_000,
          files: { "leaked.txt": "written after timeout\n" },
          pidFile,
          clearEnv: true,
        },
      },
      {
        write: { "README.md": "Growth is capped at 100.\n" },
        stdout: JSON.stringify({
          action: "fix",
          body: "Documented it.",
          commit: "Document the limit",
        }),
      },
    ]),
  );

  let scans = 0;
  const { store, origin, work } = setup({});
  const checkout = new Checkout(
    work,
    new HostExecution({
      containment: "none",
      listProcesses: async (envKey) => {
        if (++scans === 1) {
          throw new Error("transient process scan failure");
        }
        return listProcesses(envKey);
      },
    }),
  );
  t.after(() => checkout.close());
  const config = { ...DEFAULTS, checks: ["true"], agentTimeoutMinutes: 1 / 60 };
  const usage = {};
  await assert.rejects(
    deliberate({
      number: 7,
      config,
      checkout,
      reviewer: new MemoryForge(store, "reviewer-bot"),
      fixer: new MemoryForge(store, "fixer-bot"),
      agents: copilotAgents({ config, checkout, usage }),
      usage,
      push: true,
      heavy: false,
      force: false,
      log: () => {},
    }),
    /transient process scan failure/,
  );

  assert.deepEqual(store.threads.map(status), ["fix", "fix"]);
  assert.equal(store.threads[0].comments.length, 1);
  assert.equal(store.threads[1].comments.length, 1);
  assert.equal(git(origin, "rev-parse", "ferns"), store.pr.headSha);
});

test("when a detached child holds stdio open and stop recovery fails, deliberate rejects without hanging or deferring", async (t) => {
  const previousBin = process.env.AUTOREVIEW_COPILOT;
  const previousScript = process.env.FAKE_COPILOT;
  const fakeDir = mkdtempSync(join(tmpdir(), "autoreview-stop-deadline-"));
  const script = join(fakeDir, "steps.json");
  const pidFile = join(fakeDir, "detached.pid");
  process.env.AUTOREVIEW_COPILOT = FAKE;
  process.env.FAKE_COPILOT = script;
  t.after(() => {
    if (previousBin === undefined) {
      delete process.env.AUTOREVIEW_COPILOT;
    } else {
      process.env.AUTOREVIEW_COPILOT = previousBin;
    }
    if (previousScript === undefined) {
      delete process.env.FAKE_COPILOT;
    } else {
      process.env.FAKE_COPILOT = previousScript;
    }
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited
        }
      }
    }
  });

  writeFileSync(
    script,
    JSON.stringify([
      { stdout: JSON.stringify(review) },
      {
        sleepMs: 60_000,
        write: { partial: "unfinished" },
        detachedWrite: {
          delayMs: 60_000,
          files: { "leaked.txt": "written after timeout\n" },
          pidFile,
          inheritStdio: true,
        },
      },
      {
        write: { "README.md": "Growth is capped at 100.\n" },
        stdout: JSON.stringify({
          action: "fix",
          body: "Documented it.",
          commit: "Document the limit",
        }),
      },
    ]),
  );

  const { store, origin, work } = setup({});
  const checkout = new Checkout(
    work,
    new HostExecution({
      containment: "none",
      recoverTimeoutMs: 200,
      listProcesses: async () => [
        { pid: 99_999_999, ppid: 1, pgid: 99_999_999, start: "1", zombie: false, tagged: true },
      ],
    }),
  );
  t.after(() => checkout.close());
  const config = { ...DEFAULTS, checks: ["true"], agentTimeoutMinutes: 1 / 60 };
  const usage = {};
  const started = Date.now();
  await assert.rejects(
    deliberate({
      number: 7,
      config,
      checkout,
      reviewer: new MemoryForge(store, "reviewer-bot"),
      fixer: new MemoryForge(store, "fixer-bot"),
      agents: copilotAgents({ config, checkout, usage }),
      usage,
      push: true,
      heavy: false,
      force: false,
      log: () => {},
    }),
    /timed-out host processes did not stop: 99999999/,
  );

  assert.ok(Date.now() - started < 5000, "deliberate hung waiting for inherited pipes to close");
  assert.equal(existsSync(pidFile), true, "detached child never started");
  assert.equal(running(Number(readFileSync(pidFile, "utf8").trim())), true);
  assert.deepEqual(store.threads.map(status), ["fix", "fix"]);
  assert.equal(store.threads[0].comments.length, 1);
  assert.equal(store.threads[1].comments.length, 1);
  assert.equal(git(origin, "rev-parse", "ferns"), store.pr.headSha);
});

test("a later fixer failure leaves the first fix published and ready for verification on rerun", async () => {
  const { store, origin, work, calls, run } = setup({
    review: [review],
    fix: [
      guard,
      () => {
        throw new Error("fixer failed");
      },
      (_, task) => {
        assert.match(task, /Document the limit/);
        return reply();
      },
    ],
    verify: [verdict("resolved")],
  });
  const trigger = store.pr.headSha;
  await assert.rejects(run(), /fixer failed/);
  const head = git(origin, "rev-parse", "ferns");
  assert.notEqual(head, trigger);
  assert.equal(store.statuses?.[head].state, "error");
  assert.deepEqual(store.threads.map(status), ["verify", "fix"]);
  assert.equal(
    await ownPush(new Checkout(work), head, { event: "synchronize", sha: trigger }),
    false,
  );
  assert.equal(await ownPush(new Checkout(work), head, { event: "synchronize", sha: head }), true);

  store.pr.headSha = head;
  const resumed = await run();
  assert.equal(resumed.resolved, 2);
  assert.equal(calls.fix, 3);
  assert.deepEqual(resumed.commits, []);
  assert.equal(git(origin, "rev-parse", "ferns"), head);
});

test("a competing push between fixes leaves only the first answer and commit", async () => {
  const { store, origin, calls, run } = setup({
    review: [review],
    fix: [
      guard,
      (dir) => {
        // Advance the remote from the first fix without moving the fixer's checkout.
        const other = git(dir, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Theirs");
        git(dir, "push", "--quiet", "origin", `${other}:refs/heads/ferns`);
        return fix("Math.min(n * 2, 50)")(dir);
      },
    ],
  });
  // Even a temporary success for the rejected push could satisfy a required check.
  const superseded: string[] = [];
  store.onWrite = (_, action, detail) => {
    if (action.startsWith("status ") && detail.includes("Superseded by")) {
      superseded.push(detail);
    }
  };
  const outcome = await run();
  assert.match(outcome.stopped ?? "", /ferns moved/);
  assert.equal(git(origin, "log", "-1", "--format=%s", "ferns"), "Theirs");
  const first = git(origin, "rev-parse", "ferns^");
  assert.deepEqual(outcome.commits, [first]);
  assert.deepEqual(superseded, [`success: Superseded by ${first.slice(0, 7)}`]);
  assert.equal(store.statuses?.[first].description, `Stopped: ${outcome.stopped}`);
  assert.ok(store.threads[0].comments[1].body.includes(`fixed in ${first.slice(0, 7)}`));
  assert.equal(store.threads[1].comments.length, 1);
  assert.equal(calls.verify, 0);
});

test("a push without its reply is recovered on the same head without another fix", async (t) => {
  t.mock.method(
    MemoryForge.prototype,
    "reply",
    async () => {
      throw new Error("reply failed");
    },
    { times: 1 },
  );
  const { store, origin, calls, run } = setup({
    review: [{ ...review, findings: [finding] }],
    fix: [guard],
    verify: [verdict("resolved")],
  });
  await assert.rejects(run(), /reply failed/);
  const head = git(origin, "rev-parse", "ferns");
  assert.notEqual(head, store.pr.headSha);
  assert.equal(status(store.threads[0]), "fix");

  store.pr.headSha = head;
  const resumed = await run();
  assert.equal(calls.fix, 1);
  assert.equal(resumed.resolved, 1);
  assert.deepEqual(resumed.commits, []);
  assert.ok(store.threads[0].comments[1].body.includes(`fixed in ${head.slice(0, 7)}`));
  assert.equal(git(origin, "rev-parse", "ferns"), head);
});

test("a new comment on the same head still gets a fresh answer", async () => {
  const { store, origin, calls, run } = setup({ fix: [guard, reply] }, { seed: seedFinding });
  store.pr.labels = ["autofix"];
  store.nextId = 3;
  await run();
  store.pr.headSha = git(origin, "rev-parse", "ferns");
  await new MemoryForge(store, "person").reply(
    store.pr.number,
    store.threads[0],
    "What about negatives?",
  );
  await run();
  assert.equal(calls.fix, 2);
  assert.equal(readMarker(store.threads[0].comments.at(-1)?.body ?? "")?.value, "reply");
});

test("missing-reply recovery runs before earlier threads move the head", async (t) => {
  const originalReply = MemoryForge.prototype.reply;
  let replies = 0;
  t.mock.method(
    MemoryForge.prototype,
    "reply",
    async function (this: MemoryForge, ...args: Parameters<MemoryForge["reply"]>) {
      if (++replies === 2) {
        throw new Error("second reply failed");
      }
      return originalReply.apply(this, args);
    },
  );
  let recoveredHead = "";
  const { store, origin, calls, run } = setup({
    review: [review],
    fix: [
      guard,
      (dir) => {
        writeFileSync(join(dir, "README.md"), "Growth is capped at 100.\n");
        return { action: "fix", body: "Documented it.", commit: "Document the limit" };
      },
      (dir, task) => {
        assert.match(task, /Handle negatives too/);
        assert.equal(git(origin, "rev-parse", "ferns"), recoveredHead);
        assert.ok(
          store.threads[1].comments[1]?.body.includes(`fixed in ${recoveredHead.slice(0, 7)}`),
        );
        return fix("Math.max(0, Math.min(n * 2, 100))")(dir);
      },
    ],
    verify: [verdict("resolved")],
  });
  await assert.rejects(run(), /second reply failed/);
  recoveredHead = git(origin, "rev-parse", "ferns");
  const first = git(origin, "rev-parse", "ferns^");
  assert.equal(store.statuses?.[store.pr.headSha].state, "success");
  assert.equal(store.statuses?.[first].description, `Superseded by ${recoveredHead.slice(0, 7)}`);
  assert.equal(store.statuses?.[recoveredHead].state, "error");
  assert.equal(store.statuses?.[recoveredHead].description, "Failed: second reply failed");
  assert.equal(status(store.threads[0]), "verify");
  assert.equal(status(store.threads[1]), "fix");

  // A follow-up arrives on the earlier thread before the rerun, putting it ahead of the recovery candidate
  store.pr.headSha = recoveredHead;
  await new MemoryForge(store, "person").reply(
    store.pr.number,
    store.threads[0],
    "Handle negatives too.",
  );
  const resumed = await run();
  const finalHead = git(origin, "rev-parse", "ferns");
  assert.notEqual(finalHead, recoveredHead);
  assert.equal(calls.fix, 3);
  assert.equal(resumed.resolved, 2);
  assert.deepEqual(resumed.commits, [finalHead]);
  assert.ok(store.threads[1].comments[1].body.includes(`fixed in ${recoveredHead.slice(0, 7)}`));
  assert.ok(store.threads[0].comments[3].body.includes(`fixed in ${finalHead.slice(0, 7)}`));
});

test("recovery falls back to fresh thread state when a comment arrives before posting", async (t) => {
  t.mock.method(
    MemoryForge.prototype,
    "reply",
    async () => {
      throw new Error("reply failed");
    },
    { times: 1 },
  );
  const { store, origin, calls, run } = setup({
    review: [{ ...review, findings: [finding] }],
    fix: [
      guard,
      (_, task) => {
        assert.match(task, /Also guard negatives/);
        return reply();
      },
    ],
    verify: [verdict("resolved")],
  });
  await assert.rejects(run(), /reply failed/);
  const head = git(origin, "rev-parse", "ferns");
  store.pr.headSha = head;

  // Simulate a new comment landing between the initial snapshot and the pre-post confirmation
  const originalFixedComment = Checkout.prototype.fixedComments;
  t.mock.method(
    Checkout.prototype,
    "fixedComments",
    async function (this: Checkout, commit: string) {
      const id = await originalFixedComment.call(this, commit);
      await new MemoryForge(store, "person").reply(
        store.pr.number,
        store.threads[0],
        "Also guard negatives.",
      );
      return id;
    },
    { times: 1 },
  );
  const resumed = await run();
  assert.equal(calls.fix, 2);
  assert.equal(resumed.resolved, 1);
  assert.ok(
    !store.threads[0].comments.some((comment) => comment.body.includes("An earlier run pushed")),
  );
  assert.equal(readMarker(store.threads[0].comments[2].body)?.value, "reply");
});

test("recovery stops the run when the pull request head moved before posting", async (t) => {
  t.mock.method(
    MemoryForge.prototype,
    "reply",
    async () => {
      throw new Error("reply failed");
    },
    { times: 1 },
  );
  const { store, origin, work, calls, run } = setup({
    review: [{ ...review, findings: [finding] }],
    fix: [guard, reply],
    verify: [verdict("resolved")],
  });
  await assert.rejects(run(), /reply failed/);
  const head = git(origin, "rev-parse", "ferns");
  store.pr.headSha = head;

  // Simulate another push advancing the PR head between run start and recovery confirmation
  const originalFixedComment = Checkout.prototype.fixedComments;
  t.mock.method(
    Checkout.prototype,
    "fixedComments",
    async function (this: Checkout, commit: string) {
      const id = await originalFixedComment.call(this, commit);
      const other = git(work, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Theirs");
      git(work, "push", "--quiet", "origin", `${other}:refs/heads/ferns`);
      store.pr.headSha = other;
      return id;
    },
    { times: 1 },
  );
  const resumed = await run();
  assert.match(resumed.stopped ?? "", /ferns moved/);
  assert.equal(calls.fix, 1);
  assert.equal(calls.verify, 0);
  assert.deepEqual(resumed.commits, []);
  assert.equal(store.threads[0].comments.length, 1);
  assert.equal(status(store.threads[0]), "fix");
});

test("editing the latest comment in place after a failed reply sends it back to the fixer", async (t) => {
  t.mock.method(
    MemoryForge.prototype,
    "reply",
    async () => {
      throw new Error("reply failed");
    },
    { times: 1 },
  );
  const { store, origin, calls, run } = setup({
    review: [{ ...review, findings: [finding] }],
    fix: [
      guard,
      (dir, task) => {
        assert.match(task, /Also clamp negatives to zero/);
        return fix("Math.max(0, Math.min(n * 2, 100))")(dir);
      },
    ],
    verify: [verdict("resolved")],
  });
  await assert.rejects(run(), /reply failed/);
  const head = git(origin, "rev-parse", "ferns");
  assert.equal(status(store.threads[0]), "fix");

  // Edit the answered comment in place, keeping the same comment ID and PR head
  const originalId = store.threads[0].comments[0].id;
  store.threads[0].comments[0].body = store.threads[0].comments[0].body.replace(
    "Doubling overflows.",
    "Doubling overflows. Also clamp negatives to zero.",
  );
  assert.equal(store.threads[0].comments[0].id, originalId);
  store.pr.headSha = head;

  const resumed = await run();
  const finalHead = git(origin, "rev-parse", "ferns");
  assert.equal(calls.fix, 2);
  assert.equal(resumed.resolved, 1);
  assert.notEqual(finalHead, head);
  assert.deepEqual(resumed.commits, [finalHead]);
  assert.ok(
    !store.threads[0].comments.some((comment) => comment.body.includes("An earlier run pushed")),
  );
  assert.ok(store.threads[0].comments[1].body.includes(`fixed in ${finalHead.slice(0, 7)}`));
});
