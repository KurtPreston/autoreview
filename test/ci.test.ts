import "./scratch.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compose, readMarker } from "../src/markers.ts";
import { MemoryForge } from "../src/memory.ts";
import { FILE, finding, fix, git, reply, setup, verdict } from "./harness.ts";

const CI_FAILURE = {
  name: "Checks / test",
  summary: "1 test failed",
  output: "AssertionError: expected 4, got 2",
  url: "https://ci.example/runs/1",
};

test("the handoff names the opening review comment and the active CI deferral", async () => {
  const { store, run } = setup({
    review: [{ summary: "One issue.", findings: [finding] }],
    fix: [
      () => ({ action: "defer", body: "Choose a limit." }),
      () => ({
        action: "defer",
        body: "Check the build environment.",
      }),
    ],
  });
  store.nextId = 91;
  store.failedChecks = { [store.pr.headSha]: [CI_FAILURE] };
  const outcome = await run();
  assert.equal(outcome.deferred, 2);
  assert.equal(store.statuses?.[store.pr.headSha].state, "failure");
  const ci = store.comments.find((comment) => readMarker(comment.body)?.kind === "ci-fix");
  assert.ok(ci);
  assert.deepEqual(readMarker(store.comments.at(-1)?.body ?? ""), {
    role: "reviewer",
    kind: "summary",
    head: store.pr.headSha,
    baseRef: store.pr.baseRef,
    handoff: {
      version: 1,
      pr: store.pr.number,
      items: [
        { kind: "thread", commentId: 91 },
        { kind: "ci", commentId: ci.id },
      ],
    },
  });
});

test("an invalid CI comment ID fails the run instead of posting an unusable handoff", async () => {
  const { store, run } = setup({
    fix: [() => ({ action: "defer", body: "Check the build." })],
  });
  store.pr.labels = ["autofix"];
  store.failedChecks = { [store.pr.headSha]: [CI_FAILURE] };
  store.nextId = 0;
  await assert.rejects(run(), /positive, safe integer forge ID/);
  assert.equal(store.statuses?.[store.pr.headSha].state, "error");
  assert.ok(!store.comments.some((comment) => readMarker(comment.body)?.kind === "summary"));
});

test("a thread push retires the starting head's CI deferral", async () => {
  const { store, run } = setup({
    review: [{ summary: "One issue.", findings: [finding] }],
    fix: [fix("n * 3")],
    verify: [verdict("resolved")],
  });
  store.pr.labels.push("needs-author");
  store.comments.push({
    id: 105,
    author: "fixer",
    body: compose("CI", "Check the build.", {
      role: "fixer",
      kind: "ci-fix",
      head: store.pr.headSha,
      deferred: true,
    }),
    createdAt: "",
  });
  const outcome = await run();
  const summary = readMarker(store.comments.at(-1)?.body ?? "");
  assert.equal(summary?.head, outcome.commits[0]);
  assert.deepEqual(summary.handoff?.items, []);
  assert.equal(store.statuses?.[outcome.commits[0]].state, "success");
  assert.ok(!store.pr.labels.includes("needs-author"));
});

test("a retry after an interrupted CI deferral publishes the missing handoff without duplicating", async (t) => {
  const { store, calls, run } = setup({
    review: [{ summary: "Looks fine.", findings: [] }],
    fix: [() => ({ action: "defer", body: "Check the build environment." })],
  });
  const head = store.pr.headSha;
  await run();
  const green = store.comments.at(-1);
  assert.deepEqual(readMarker(green?.body ?? "")?.handoff?.items, []);
  assert.equal(store.statuses?.[head].state, "success");

  // CI fails later on the same head; the run posts the deferral, then fails before the summary.
  store.failedChecks = { [head]: [CI_FAILURE] };
  const originalComment = MemoryForge.prototype.comment;
  let failSummary = true;
  t.mock.method(
    MemoryForge.prototype,
    "comment",
    async function (this: MemoryForge, number: number, body: string) {
      if (failSummary && readMarker(body)?.kind === "summary") {
        failSummary = false;
        throw new Error("502 Bad Gateway");
      }
      return originalComment.call(this, number, body);
    },
  );
  await assert.rejects(run(), /502 Bad Gateway/);
  const ci = store.comments.find((comment) => readMarker(comment.body)?.kind === "ci-fix");
  assert.ok(ci);
  assert.equal(
    store.comments.findLast((comment) => readMarker(comment.body)?.kind === "summary"),
    green,
  );
  assert.ok(!store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[head].state, "error");

  // The retry skips CI repair because the marker exists, but finishes publishing the handoff.
  const recovered = await run();
  assert.equal(calls.fix, 1);
  assert.equal(recovered.skipped, undefined);
  assert.equal(recovered.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[head].state, "failure");
  const published = store.comments.at(-1);
  assert.deepEqual(readMarker(published?.body ?? "")?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [{ kind: "ci", commentId: ci.id }],
  });

  // Once the handoff is current, a further idle rerun posts no duplicate summary.
  const idle = await run();
  assert.ok(idle.skipped);
  assert.equal(idle.deferred, 1);
  assert.equal(store.comments.at(-1), published);
  assert.equal(store.statuses?.[head].state, "failure");
});

test("with only autofix, a passing author commit clears the configured defer label without posting a summary", async () => {
  const { store, work, run } = setup(
    {
      fix: [() => ({ action: "defer", body: "Check the build environment." })],
    },
    {
      config: { deferLabel: "author-input" },
      seed: (store) => {
        store.pr.labels = ["autofix"];
        store.failedChecks = { [store.pr.headSha]: [CI_FAILURE] };
      },
    },
  );
  const first = await run();
  assert.equal(first.deferred, 1);
  assert.ok(store.pr.labels.includes("author-input"));
  const firstSummary = store.comments.at(-1);
  assert.equal(readMarker(firstSummary?.body ?? "")?.kind, "summary");
  assert.equal(store.statuses?.[store.pr.headSha].state, "failure");

  // Author pushes a new commit whose CI checks pass, with no open threads.
  git(work, "checkout", "--quiet", "-B", "ferns", "origin/ferns");
  writeFileSync(join(work, "a.ts"), FILE.replace("n * 2", "n * 5"));
  git(work, "commit", "--quiet", "-am", "Author fixes CI");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  git(work, "checkout", "--quiet", "--detach");
  const nextHead = git(work, "rev-parse", "HEAD");
  store.pr.headSha = nextHead;
  store.diff = git(work, "diff", "main...HEAD");
  store.failedChecks = {};

  const second = await run();
  assert.ok(second.skipped);
  assert.equal(second.deferred, 0);
  assert.equal(store.comments.at(-1), firstSummary);
  assert.ok(!store.pr.labels.includes("author-input"));
  assert.equal(store.statuses?.[nextHead].state, "success");
});

test("a retry after a failed defer-label write reconciles the label without duplicating the summary", async (t) => {
  const { store, calls, run } = setup(
    {
      fix: [() => ({ action: "defer", body: "Check the build environment." })],
    },
    {
      seed: (store) => {
        store.pr.labels = ["autofix"];
        store.failedChecks = { [store.pr.headSha]: [CI_FAILURE] };
      },
    },
  );
  const head = store.pr.headSha;
  const originalAddLabel = MemoryForge.prototype.addLabel;
  let failLabel = true;
  t.mock.method(
    MemoryForge.prototype,
    "addLabel",
    async function (this: MemoryForge, number: number, name: string) {
      if (failLabel && name === "needs-author") {
        failLabel = false;
        throw new Error("502 Bad Gateway");
      }
      return originalAddLabel.call(this, number, name);
    },
  );
  await assert.rejects(run(), /502 Bad Gateway/);
  const published = store.comments.at(-1);
  assert.equal(readMarker(published?.body ?? "")?.kind, "summary");
  assert.ok(!store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[head].state, "error");

  const recovered = await run();
  assert.equal(calls.fix, 1);
  assert.ok(recovered.skipped);
  assert.equal(recovered.deferred, 1);
  assert.equal(store.comments.at(-1), published);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[head].state, "failure");
});

test("an outside reply arriving during CI repair is handled instead of turning the review green", async () => {
  const seen: string[] = [];
  const { store, calls, run } = setup({
    review: [{ summary: "One issue.", findings: [finding] }],
    fix: [
      () => ({ action: "defer", body: "Choose a limit." }),
      (dir) => {
        store.threads[0].comments.push({
          id: 99,
          author: "kurt",
          body: "Can we keep the limit at 100?",
          createdAt: "",
        });
        return fix("n * 4")(dir);
      },
      (_, task) => {
        seen.push(task);
        return reply();
      },
    ],
    verify: [verdict("defer")],
  });
  await run();
  const threadId = store.threads[0].comments[0].id;
  assert.equal(store.statuses?.[store.pr.headSha].state, "failure");

  // CI fails on the deferred head; the outside reply lands while the CI fixer runs.
  store.failedChecks = { [store.pr.headSha]: [CI_FAILURE] };
  const outcome = await run();
  const pushed = outcome.commits[0];
  assert.ok(pushed);
  assert.deepEqual(calls, { review: 1, fix: 3, verify: 1 });
  assert.match(seen[0], /Can we keep the limit at 100\?/);
  assert.equal(outcome.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[pushed].state, "failure");
  assert.deepEqual(readMarker(store.comments.at(-1)?.body ?? "")?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [{ kind: "thread", commentId: threadId }],
  });
});

test("a follow-up thread push runs final-head CI handling before summarising", async () => {
  const env = setup({
    review: [{ summary: "One issue.", findings: [finding] }],
    fix: [
      () => ({ action: "defer", body: "Choose a limit." }),
      (dir) => {
        env.store.threads[0].comments.push({
          id: 99,
          author: "kurt",
          body: "Clamp it at 100.",
          createdAt: "",
        });
        return fix("n * 4")(dir);
      },
      fix("Math.min(n * 4, 100)"),
      () => ({ action: "defer", body: "Check the new limit in CI." }),
    ],
    verify: [
      (keys) => {
        const followUpHead = git(env.origin, "rev-parse", "ferns");
        env.store.failedChecks = { [followUpHead]: [CI_FAILURE] };
        return verdict("resolved")(keys);
      },
    ],
  });
  await env.run();
  assert.equal(env.store.statuses?.[env.store.pr.headSha].state, "failure");

  // CI fails on the deferred head; a late reply arrives during CI repair, and its fix fails CI too.
  env.store.failedChecks = { [env.store.pr.headSha]: [CI_FAILURE] };
  const outcome = await env.run();
  assert.equal(outcome.commits.length, 2);
  const [ciHead, threadHead] = outcome.commits;
  assert.deepEqual(env.calls, { review: 1, fix: 4, verify: 1 });
  assert.equal(outcome.resolved, 1);
  assert.equal(outcome.deferred, 1);
  assert.ok(env.store.pr.labels.includes("needs-author"));
  assert.equal(env.store.statuses?.[ciHead].state, "success");
  assert.equal(env.store.statuses?.[threadHead].state, "failure");
  const ciDeferral = env.store.comments.find((comment) => {
    const marker = readMarker(comment.body);
    return marker?.kind === "ci-fix" && marker.deferred && marker.head === threadHead;
  });
  assert.ok(ciDeferral);
  const summary = readMarker(env.store.comments.at(-1)?.body ?? "");
  assert.equal(summary?.head, threadHead);
  assert.deepEqual(summary?.handoff, {
    version: 1,
    pr: env.store.pr.number,
    items: [{ kind: "ci", commentId: ciDeferral.id }],
  });
});

test("late thread activity that arrives again before summarising checkpoints instead of going green", async (t) => {
  let injectBeforeSummary = false;
  let injected = false;
  const { store, calls, run } = setup({
    review: [{ summary: "One issue.", findings: [finding] }],
    fix: [
      () => ({ action: "defer", body: "Choose a limit." }),
      (dir) => {
        store.threads[0].comments.push({
          id: 99,
          author: "kurt",
          body: "First late reply.",
          createdAt: "",
        });
        return fix("n * 4")(dir);
      },
      reply,
      reply,
    ],
    verify: [
      (keys) => {
        injectBeforeSummary = true;
        return verdict("defer")(keys);
      },
      verdict("resolved"),
    ],
  });
  await run();

  // After the follow-up round finishes with no open moves, inject a reply right before summarising.
  const originalThreads = MemoryForge.prototype.threads;
  let scansAfterVerify = 0;
  t.mock.method(MemoryForge.prototype, "threads", async function (this: MemoryForge) {
    if (injectBeforeSummary && !injected && ++scansAfterVerify === 3) {
      injected = true;
      store.threads[0].comments.push({
        id: 100,
        author: "kurt",
        body: "Second late reply.",
        createdAt: "",
      });
    }
    return originalThreads.call(this);
  });

  store.failedChecks = { [store.pr.headSha]: [CI_FAILURE] };
  const paused = await run();
  const pushed = paused.commits[0];
  assert.ok(pushed);
  assert.match(paused.paused ?? "", /New thread activity/);
  assert.equal(store.statuses?.[pushed].state, "pending");
  assert.match(store.statuses?.[pushed].description ?? "", /new thread activity/);
  const checkpointComment = store.comments.at(-1);
  assert.equal(readMarker(checkpointComment?.body ?? "")?.kind, "checkpoint");
  assert.doesNotMatch(checkpointComment?.body ?? "", /Time budget reached/);

  // Resuming on the pushed head handles the second reply and publishes the completed verdict.
  store.pr.headSha = pushed;
  store.failedChecks = {};
  const done = await run();
  assert.equal(done.paused, undefined);
  assert.equal(done.resolved, 1);
  assert.equal(done.deferred, 0);
  assert.deepEqual(calls, { review: 1, fix: 4, verify: 2 });
  assert.equal(store.statuses?.[pushed].state, "success");
  assert.deepEqual(readMarker(store.comments.at(-1)?.body ?? "")?.handoff?.items, []);
});

test("late thread activity after reaching maxRounds checkpoints instead of starting another round", async () => {
  const env = setup(
    {
      review: [
        { summary: "One issue.", findings: [finding] },
        { summary: "CI fix looks fine.", findings: [] },
      ],
      fix: [
        fix("n * 4"),
        (dir) => {
          env.store.threads.push({
            id: "outside",
            key: "README.md:+1",
            path: "README.md",
            line: 1,
            side: "new",
            resolved: false,
            comments: [{ id: 99, author: "kurt", body: "Mention the new factor.", createdAt: "" }],
          });
          return fix("n * 5")(dir);
        },
        reply,
      ],
      verify: [
        (keys) => {
          const fixedHead = git(env.origin, "rev-parse", "ferns");
          env.store.failedChecks = { [fixedHead]: [CI_FAILURE] };
          return verdict("resolved")(keys);
        },
        verdict("resolved"),
      ],
    },
    { config: { maxRounds: 1 } },
  );

  // Round 1 uses the full maxRounds allowance; a late thread during CI repair must checkpoint.
  const paused = await env.run();
  const pushed = paused.commits.at(-1);
  assert.ok(pushed);
  assert.match(paused.paused ?? "", /New thread activity/);
  assert.deepEqual(env.calls, { review: 1, fix: 2, verify: 1 });
  assert.equal(env.store.statuses?.[pushed].state, "pending");
  const checkpoint = readMarker(env.store.comments.at(-1)?.body ?? "");
  assert.equal(checkpoint?.kind, "checkpoint");
  assert.equal(checkpoint?.round, undefined);
  assert.equal(env.store.threads[1].comments.length, 1);

  // Resuming handles the late thread in a fresh round without deferring it at the old cap.
  env.store.pr.headSha = pushed;
  env.store.failedChecks = {};
  const done = await env.run();
  assert.equal(done.paused, undefined);
  assert.equal(done.resolved, 1);
  assert.equal(done.deferred, 0);
  assert.deepEqual(env.calls, { review: 2, fix: 3, verify: 2 });
  assert.equal(env.store.statuses?.[pushed].state, "success");
  assert.equal(readMarker(env.store.threads[1].comments.at(-1)?.body ?? "")?.value, "resolved");
});

test("a post-CI follow-up pass preserves the round number and severity thresholds", async () => {
  const env = setup(
    {
      review: [{ summary: "One issue.", findings: [finding] }],
      fix: [
        fix("n * 4"),
        (dir) => {
          env.store.threads.push({
            id: "outside",
            key: "README.md:+1",
            path: "README.md",
            line: 1,
            side: "new",
            resolved: false,
            comments: [{ id: 99, author: "kurt", body: "Clamp the factor.", createdAt: "" }],
          });
          return fix("n * 5")(dir);
        },
        fix("n * 6"),
      ],
      verify: [
        (keys) => {
          const fixedHead = git(env.origin, "rev-parse", "ferns");
          env.store.failedChecks = { [fixedHead]: [CI_FAILURE] };
          return verdict("resolved")(keys);
        },
        (keys) => ({
          ...verdict("resolved")(keys),
          findings: [{ ...finding, severity: "minor", body: "Minor follow-up style note." }],
        }),
      ],
    },
    { config: { maxRounds: 2 } },
  );

  // Round 1 runs before CI, so the follow-up pass runs as round 2 and demotes new minors.
  const outcome = await env.run();
  assert.equal(outcome.paused, undefined);
  assert.deepEqual(env.calls, { review: 1, fix: 3, verify: 2 });
  assert.equal(env.store.threads.length, 2);
  assert.equal(outcome.resolved, 1);
  assert.equal(outcome.deferred, 0);
  const summary = env.store.comments.at(-1)?.body ?? "";
  assert.equal(readMarker(summary)?.kind, "summary");
  assert.match(summary, /Nonblocking review notes:/);
  assert.match(summary, /Minor follow-up style note\./);
});

test("autofix notices failing CI checks, commits and pushes a fix, and posts a ci-fix comment", async () => {
  const tasks: string[] = [];
  const env = setup(
    {
      fix: [
        (dir, task) => {
          tasks.push(task);
          return fix("n * 4")(dir);
        },
      ],
    },
    {
      seed: (store) => {
        // Autofix-only run with no open threads and one failing CI check
        store.pr.labels = ["autofix"];
        store.failedChecks = { [store.pr.headSha]: [CI_FAILURE] };
      },
    },
  );

  const outcome = await env.run();
  assert.equal(outcome.skipped, undefined);
  assert.equal(outcome.commits.length, 1);
  assert.equal(env.calls.fix, 1);
  assert.match(tasks[0], /Checks \/ test/);
  assert.match(tasks[0], /AssertionError: expected 4, got 2/);
  assert.match(tasks[0], /Run only the smallest relevant test or reproduction/);
  assert.match(tasks[0], /Configured checks for the pull request: `true`/);

  // The fix commit was pushed to origin and recorded with a ci-fix marker
  assert.equal(git(env.origin, "rev-parse", "ferns"), outcome.commits[0]);
  const ciComment = env.store.comments.find((c) => readMarker(c.body)?.kind === "ci-fix");
  assert.ok(ciComment);
  assert.equal(readMarker(ciComment.body)?.value, "fix");
  assert.equal(readMarker(ciComment.body)?.head, env.store.pr.headSha);
});

test("CI failures on an already-handled head are skipped", async () => {
  const env = setup(
    {},
    {
      seed: (store) => {
        store.pr.labels = ["autofix"];
        store.failedChecks = { [store.pr.headSha]: [CI_FAILURE] };
        store.comments.push({
          id: 10,
          author: "fixer-bot",
          body: compose("Autoreview fixer", "Already handled.", {
            role: "fixer",
            kind: "ci-fix",
            value: "reply",
            head: store.pr.headSha,
          }),
          createdAt: "",
        });
      },
    },
  );

  const outcome = await env.run();
  assert.ok(outcome.skipped);
  assert.equal(env.calls.fix, 0);
});

test("after 2 consecutive CI-fix attempts, autoreview defers to the author and sets needs-author", async () => {
  const env = setup(
    {
      fix: [fix("n * 3"), fix("n * 4")],
    },
    {
      seed: (store) => {
        store.pr.labels = ["autofix"];
        store.failedChecks = { [store.pr.headSha]: [CI_FAILURE] };
      },
    },
  );

  // Attempt 1 fixes CI and moves the PR head to the fixer's commit
  const first = await env.run();
  assert.equal(first.commits.length, 1);
  env.store.pr.headSha = first.commits[0];
  env.store.failedChecks = { [first.commits[0]]: [CI_FAILURE] };

  // Attempt 2 tries once more
  const second = await env.run();
  assert.equal(second.commits.length, 1);
  env.store.pr.headSha = second.commits[0];
  env.store.failedChecks = { [second.commits[0]]: [CI_FAILURE] };

  // Attempt 3 hits the 2-attempt cap and defers without calling the fixer
  const third = await env.run();
  assert.equal(env.calls.fix, 2);
  assert.equal(third.commits.length, 0);
  assert.equal(third.deferred, 1);
  assert.ok(env.store.pr.labels.includes("needs-author"));

  const deferrals = env.store.comments.filter((c) => readMarker(c.body)?.deferred === true);
  assert.equal(deferrals.length, 1);
  assert.match(deferrals[0].body, /2 consecutive autofix attempts/);
  const last = env.store.comments.at(-1);
  assert.equal(readMarker(last?.body ?? "")?.role, "fixer");
  assert.deepEqual(readMarker(last?.body ?? "")?.handoff?.items, [
    { kind: "ci", commentId: deferrals[0].id },
  ]);
  assert.equal(env.store.statuses?.[second.commits[0]].state, "failure");
  assert.ok((await env.run()).skipped);
  assert.equal(env.store.comments.at(-1), last);
  assert.equal(env.store.statuses?.[second.commits[0]].state, "failure");

  // An author commit pushed on top of origin/ferns resets the consecutive attempt cap
  git(env.work, "checkout", "--quiet", "-B", "ferns", "origin/ferns");
  writeFileSync(join(env.work, "a.ts"), FILE.replace("n * 2", "n * 5"));
  git(env.work, "commit", "--quiet", "-am", "Author's change");
  git(env.work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  git(env.work, "checkout", "--quiet", "--detach");
  env.store.pr.headSha = git(env.work, "rev-parse", "HEAD");
  env.store.diff = git(env.work, "diff", "main...HEAD");
  env.store.failedChecks = { [env.store.pr.headSha]: [CI_FAILURE] };
  env.agents.fix = async () => fix("n * 6")(env.work);
  const fourth = await env.run();
  assert.equal(fourth.stopped, undefined);
  assert.equal(fourth.commits.length, 1);
  assert.equal(fourth.deferred, 0);
  assert.ok(!env.store.pr.labels.includes("needs-author"));
});

test("fixChecks: false disables CI-failure autofixing", async () => {
  const env = setup(
    {},
    {
      config: { fixChecks: false },
      seed: (store) => {
        store.pr.labels = ["autofix"];
        store.failedChecks = { [store.pr.headSha]: [CI_FAILURE] };
      },
    },
  );

  const outcome = await env.run();
  assert.ok(outcome.skipped);
  assert.equal(env.calls.fix, 0);
});

test("autoreview alone (without autofix) ignores failing CI checks", async () => {
  const env = setup(
    {
      review: [{ summary: "Fine.", findings: [] }],
    },
    {
      seed: (store) => {
        store.pr.labels = ["autoreview"];
        store.failedChecks = { [store.pr.headSha]: [CI_FAILURE] };
      },
    },
  );

  const outcome = await env.run();
  assert.equal(outcome.commits.length, 0);
  assert.equal(env.calls.fix, 0);
});

test("a CI fix that fails local checks retries once, then discards and defers to the author", async () => {
  const env = setup(
    {
      fix: [fix("n * 3"), fix("n * 4")],
    },
    {
      config: { checks: ["false"] },
      seed: (store) => {
        store.pr.labels = ["autofix"];
        store.failedChecks = { [store.pr.headSha]: [CI_FAILURE] };
      },
    },
  );

  const outcome = await env.run();
  assert.equal(env.calls.fix, 2);
  assert.equal(outcome.commits.length, 0);
  assert.equal(outcome.deferred, 1);
  assert.ok(env.store.pr.labels.includes("needs-author"));
});

test("a CI fix carrying a decision flags author-review", async () => {
  const env = setup(
    {
      fix: [
        (dir) => {
          writeFileSync(join(dir, "a.ts"), FILE.replace("n * 2", "n * 4"));
          return {
            action: "fix",
            body: "Updated grow() to match the test.",
            commit: "Match expected multiplier",
            decision: {
              chose: "Changed grow() to multiply by 4.",
              alternative: "Update the test expectation to 2 instead.",
            },
          };
        },
      ],
    },
    {
      seed: (store) => {
        store.pr.labels = ["autofix"];
        store.failedChecks = { [store.pr.headSha]: [CI_FAILURE] };
      },
    },
  );

  const outcome = await env.run();
  assert.equal(outcome.commits.length, 1);
  assert.equal(outcome.decided, 1);
  assert.ok(env.store.pr.labels.includes("author-review"));
});
