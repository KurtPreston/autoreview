import "./scratch.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compose, readMarker } from "../src/markers.ts";
import { MemoryForge } from "../src/memory.ts";
import { FILE, finding, fix, git, setup, verdict } from "./harness.ts";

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
