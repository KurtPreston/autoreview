import "./scratch.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Comment } from "../src/forge.ts";
import { compose, readMarker } from "../src/markers.ts";
import { status } from "../src/loop.ts";
import { MemoryForge, type Store } from "../src/memory.ts";
import type { Answer } from "../src/schemas.ts";
import { authorCommits, finding, fix, key, reply, seedFinding, setup, verdict } from "./harness.ts";

/** A thread on a.ts line 2 that someone other than autoreview opened. */
function seedThread(store: Store, comments: Omit<Comment, "id" | "createdAt">[]): void {
  store.threads.push({
    id: "9",
    key,
    path: "a.ts",
    line: 2,
    side: "new",
    resolved: false,
    comments: comments.map((comment, index) => ({ ...comment, id: 90 + index, createdAt: "" })),
  });
}

const fromBot = { author: "lint-bot[bot]", bot: true, body: "Doubling may overflow." };
const fromPerson = { author: "sam", body: "Should this clamp?" };

/** Labels and seeds a pull request with one thread from someone else. */
function seeded(labels: string[], comments: Omit<Comment, "id" | "createdAt">[]) {
  return {
    seed: (store: Store) => {
      store.pr.labels = labels;
      seedThread(store, comments);
    },
  };
}

test("with only autofix, a bot's thread is answered and left open", async () => {
  const { store, calls, run } = setup(
    { fix: [fix("Math.min(n * 2, MAX)")] },
    seeded(["autofix"], [fromBot]),
  );
  const outcome = await run();
  assert.equal(calls.fix, 1);
  assert.equal(outcome.waiting, 1);
  const [thread] = store.threads;
  assert.equal(thread.resolved, false);
  assert.match(thread.comments.at(-1)?.body ?? "", /fixed in [0-9a-f]{7}/);
  assert.match(store.comments.at(-1)?.body ?? "", /left open for the commenter:/);
});

test("with both labels, the reviewer verifies and resolves a bot's thread", async () => {
  const { store, calls, run } = setup(
    { fix: [fix("Math.min(n * 2, MAX)")], verify: [verdict("resolved")] },
    seeded(["autoreview", "autofix"], [fromBot]),
  );
  const outcome = await run();
  assert.deepEqual([calls.fix, calls.verify], [1, 1]);
  assert.equal(outcome.resolved, 1);
  assert.equal(store.threads[0].resolved, true);
});

test("with both labels, a person's thread gets the verdict and stays open for them", async () => {
  const { store, run } = setup(
    { fix: [fix("Math.min(n * 2, MAX)")], verify: [verdict("resolved")] },
    seeded(["autoreview", "autofix"], [fromPerson]),
  );
  const outcome = await run();
  const [thread] = store.threads;
  assert.equal(thread.resolved, false);
  assert.equal(status(thread), "waiting");
  assert.deepEqual([outcome.resolved, outcome.waiting], [0, 1]);
  assert.equal(store.statuses?.[outcome.commits[0]].state, "success");
  assert.deepEqual(readMarker(store.comments.at(-1)?.body ?? "")?.handoff?.items, []);
  assert.match(store.comments.at(-1)?.body ?? "", /left open for the commenter:[\s\S]*a\.ts:2/);
});

test("a deferred thread opened by a person becomes waiting and green once recheck resolves it", async () => {
  const env = setup(
    {
      fix: [() => ({ action: "defer", body: "Your call on clamping." })],
      verify: [verdict("resolved")],
    },
    seeded(["autoreview", "autofix"], [fromPerson]),
  );
  const first = await env.run();
  const [thread] = env.store.threads;
  assert.equal(first.deferred, 1);
  assert.equal(status(thread), "deferred");
  assert.ok(env.store.pr.labels.includes("needs-author"));
  assert.equal(env.store.statuses?.[env.store.pr.headSha].state, "failure");
  assert.deepEqual(readMarker(env.store.comments.at(-1)?.body ?? "")?.handoff?.items, [
    { kind: "thread", commentId: thread.comments[0].id },
  ]);

  // Author pushes a commit without replying in the thread; recheck accepts it and leaves it open.
  authorCommits(env, "Math.min(n * 2, MAX)");
  const second = await env.run();
  assert.equal(env.calls.verify, 1);
  assert.equal(env.calls.fix, 1);
  assert.equal(thread.resolved, false);
  assert.equal(status(thread), "waiting");
  assert.deepEqual([second.resolved, second.deferred, second.waiting], [0, 0, 1]);
  assert.ok(!env.store.pr.labels.includes("needs-author"));
  assert.equal(env.store.statuses?.[env.store.pr.headSha].state, "success");
  assert.deepEqual(readMarker(env.store.comments.at(-1)?.body ?? "")?.handoff?.items, []);
  assert.match(env.store.comments.at(-1)?.body ?? "", /left open for the commenter:[\s\S]*a\.ts:2/);

  // A further commit doesn't recheck the accepted thread again.
  authorCommits(env, "Math.min(n * 2, LIMIT)");
  const third = await env.run();
  assert.equal(env.calls.verify, 1);
  assert.equal(thread.resolved, false);
  assert.deepEqual([third.deferred, third.waiting], [0, 1]);
  assert.equal(env.store.statuses?.[env.store.pr.headSha].state, "success");
});

test("a deferral mentions the person who commented, but never a bot", async () => {
  const defer = (): Answer => ({ action: "defer", body: "This reshapes the API; your call." });
  const person = setup({ fix: [defer] }, seeded(["autofix"], [fromBot, fromPerson]));
  const outcome = await person.run();
  assert.equal(outcome.deferred, 1);
  const answer = person.store.threads[0].comments.at(-1)?.body ?? "";
  assert.match(answer, /for @sam/);
  assert.match(answer, /^@sam This reshapes/m);

  // Only a bot has spoken, so no one is mentioned
  const bot = setup({ fix: [defer] }, seeded(["autofix"], [fromBot]));
  await bot.run();
  assert.doesNotMatch(bot.store.threads[0].comments.at(-1)?.body ?? "", /@/);
});

test("a person's reply in our thread goes back to the fixer", async () => {
  const { store, calls, run } = setup(
    { fix: [reply], verify: [verdict("resolved")] },
    {
      seed: (store) => {
        seedFinding(store);
        store.threads[0].comments.push({ id: 3, author: "kurt", body: "Why?", createdAt: "" });
      },
    },
  );
  const outcome = await run();
  assert.deepEqual([calls.fix, calls.verify], [1, 1]);
  assert.match(store.threads[0].comments.at(-2)?.body ?? "", /can't overflow/);
  assert.equal(outcome.resolved, 1);
});

test("with only autoreview, a person's reply makes our finding the author's", async () => {
  const { store, calls, run } = setup(
    {},
    {
      seed: (store) => {
        store.pr.labels = ["autoreview"];
        seedFinding(store);
        store.threads[0].comments.push({ id: 3, author: "kurt", body: "Later.", createdAt: "" });
        seedThread(store, [fromPerson]);
      },
    },
  );
  const outcome = await run();
  assert.equal(calls.fix, 0);
  assert.equal(outcome.deferred, 1);
  assert.doesNotMatch(store.comments.at(-1)?.body ?? "", /Should this clamp/);
});

test("a deferred thread the author answers goes back to the fixer", async () => {
  const deferred = compose("x", "Your call.", { role: "fixer", kind: "answer", deferred: true });
  const { calls, run } = setup(
    { fix: [reply], verify: [verdict("resolved")] },
    {
      seed: (store) => {
        seedFinding(store);
        const { comments } = store.threads[0];
        comments.push({ id: 3, author: "fixer-bot", body: deferred, createdAt: "" });
        comments.push({ id: 4, author: "kurt", body: "Keep it as is.", createdAt: "" });
      },
    },
  );
  await run();
  assert.equal(calls.fix, 1);
});

test("outside replies on the same head can narrow a handoff, then settle it", async () => {
  const { store, run, calls } = setup(
    {
      review: [
        { summary: "Two issues.", findings: [finding, { ...finding, line: 1, severity: "minor" }] },
      ],
      fix: [reply, reply, reply, reply, reply],
      verify: [
        verdict("defer"),
        (keys, task) => {
          assert.deepEqual(keys, [key, "a.ts:+1"]);
          assert.match(task, /First clarification/);
          return {
            threads: [
              ...verdict("resolved")([key]).threads,
              ...verdict("defer")(["a.ts:+1"]).threads,
            ],
            findings: [],
          };
        },
        (keys, task) => {
          assert.deepEqual(keys, ["a.ts:+1"]);
          assert.match(task, /Second clarification/);
          return verdict("resolved")(keys);
        },
      ],
    },
    { config: { deferLabel: "author-input" } },
  );
  const head = store.pr.headSha;
  const outside = new MemoryForge(store, "repairer");
  const items = () => {
    const summary = readMarker(store.comments.at(-1)?.body ?? "");
    assert.equal(summary?.kind, "summary");
    assert.equal(summary.head, head);
    return summary.handoff?.items;
  };
  await run();
  const expected = store.threads.map((t) => ({ kind: "thread", commentId: t.comments[0].id }));
  assert.equal(expected.length, 2);
  assert.deepEqual(items(), expected);
  assert.equal(store.statuses?.[head].state, "failure");
  assert.ok(store.pr.labels.includes("author-input"));

  // A label event without replies must not create another repair request.
  const original = structuredClone(store.comments);
  assert.ok((await run()).skipped);
  assert.deepEqual(store.comments, original);
  assert.equal(store.statuses?.[head].state, "failure");
  assert.deepEqual(calls, { review: 1, fix: 2, verify: 1 });

  // Answer the entire set before triggering one run. The minor issue still needs work.
  for (const thread of store.threads) {
    await outside.reply(store.pr.number, thread, "First clarification.");
  }
  assert.deepEqual((await run()).commits, []);
  assert.deepEqual(items(), expected.slice(1));
  assert.equal(store.statuses?.[head].state, "failure");
  assert.ok(store.pr.labels.includes("author-input"));

  await outside.reply(store.pr.number, store.threads[1], "Second clarification.");
  assert.deepEqual((await run()).commits, []);
  assert.deepEqual(calls, { review: 1, fix: 5, verify: 3 });
  assert.deepEqual(store.threads.map(status), ["resolved", "resolved"]);
  assert.deepEqual(items(), []);
  assert.equal(store.statuses?.[head].state, "success");
  assert.ok(!store.pr.labels.includes("author-input"));
});

test("a retry after an interrupted same-head resolution publishes the cleared handoff", async (t) => {
  const { store, run, calls } = setup({
    review: [{ summary: "One issue.", findings: [finding] }],
    fix: [reply, reply],
    verify: [verdict("defer"), verdict("resolved")],
  });
  const head = store.pr.headSha;
  await run();
  assert.deepEqual(readMarker(store.comments.at(-1)?.body ?? "")?.handoff?.items, [
    { kind: "thread", commentId: store.threads[0].comments[0].id },
  ]);

  // An outside reply settles the thread on the same head, then publication fails before the summary.
  await new MemoryForge(store, "repairer").reply(store.pr.number, store.threads[0], "Clarified.");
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
  assert.equal(status(store.threads[0]), "resolved");
  assert.ok(store.pr.labels.includes("needs-author"));

  // The retry publishes the clearing summary and removes the label without re-running agents.
  const recovered = await run();
  assert.equal(recovered.skipped, undefined);
  assert.equal(recovered.deferred, 0);
  assert.deepEqual(calls, { review: 1, fix: 2, verify: 2 });
  const cleared = store.comments.at(-1);
  assert.deepEqual(readMarker(cleared?.body ?? "")?.handoff?.items, []);
  assert.ok(!store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[head].state, "success");

  // A subsequent idle rerun posts nothing further.
  assert.ok((await run()).skipped);
  assert.equal(store.comments.at(-1), cleared);
});

test("a retry after an interrupted same-head re-deferral publishes a new summary ID once", async (t) => {
  const { store, run, calls } = setup({
    review: [{ summary: "One issue.", findings: [finding] }],
    fix: [reply, reply],
    verify: [verdict("defer"), verdict("defer")],
  });
  const head = store.pr.headSha;
  await run();
  const threadId = store.threads[0].comments[0].id;
  const firstSummary = store.comments.at(-1);
  assert.ok(firstSummary);
  assert.deepEqual(readMarker(firstSummary.body)?.handoff?.items, [
    { kind: "thread", commentId: threadId },
  ]);

  // An outside reply triggers another round that defers the same thread again, then summary fails.
  await new MemoryForge(store, "repairer").reply(store.pr.number, store.threads[0], "Try again.");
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
  assert.equal(status(store.threads[0]), "deferred");
  assert.equal(store.comments.at(-1), firstSummary);
  assert.equal(store.statuses?.[head].state, "error");

  // The retry publishes a new summary comment ID for the repeated deferral without re-running agents.
  const recovered = await run();
  assert.equal(recovered.skipped, undefined);
  assert.equal(recovered.deferred, 1);
  assert.deepEqual(calls, { review: 1, fix: 2, verify: 2 });
  const secondSummary = store.comments.at(-1);
  assert.ok(secondSummary);
  assert.notEqual(secondSummary.id, firstSummary.id);
  assert.deepEqual(readMarker(secondSummary.body)?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [{ kind: "thread", commentId: threadId }],
  });
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[head].state, "failure");

  // An unchanged idle retry posts no duplicate summary and keeps the failure verdict.
  const idle = await run();
  assert.ok(idle.skipped);
  assert.equal(idle.deferred, 1);
  assert.equal(store.comments.at(-1), secondSummary);
  assert.equal(store.statuses?.[head].state, "failure");
});

test("a finding on a line someone else commented on is still posted inline", async () => {
  const { store, run } = setup(
    {
      review: [{ summary: "One problem.", findings: [finding] }],
      fix: [reply],
      verify: [verdict("resolved")],
    },
    seeded(["autoreview", "autofix"], [fromPerson]),
  );
  await run();
  const markers = store.threads.flatMap((t) => t.comments.map((c) => readMarker(c.body)));
  assert.ok(markers.some((marker) => marker?.kind === "finding"));
  assert.doesNotMatch(store.comments[0]?.body ?? "", /Outside the diff/);
  assert.equal(store.threads[0].resolved, false);

  // With only autoreview, a finding that joins someone else's thread still gates the review
  // while leaving thread resolution with the person who opened it.
  const reviewOnly = setup(
    {
      review: [{ summary: "One problem.", findings: [{ ...finding, severity: "blocker" }] }],
      verify: [verdict("resolved")],
    },
    seeded(["autoreview"], [fromPerson]),
  );
  const first = await reviewOnly.run();
  const [thread] = reviewOnly.store.threads;
  assert.equal(first.deferred, 1);
  assert.equal(thread.resolved, false);
  assert.ok(reviewOnly.store.pr.labels.includes("needs-author"));
  assert.equal(reviewOnly.store.statuses?.[reviewOnly.store.pr.headSha].state, "failure");
  assert.deepEqual(readMarker(reviewOnly.store.comments.at(-1)?.body ?? "")?.handoff?.items, [
    { kind: "thread", commentId: thread.comments[0].id },
  ]);

  // Rechecking a later commit accepts the joined finding without resolving the person's thread.
  authorCommits(reviewOnly, "Math.min(n * 2, MAX)");
  const second = await reviewOnly.run();
  assert.equal(reviewOnly.calls.verify, 1);
  assert.equal(thread.resolved, false);
  assert.equal(status(thread), "waiting");
  assert.deepEqual([second.deferred, second.waiting], [0, 1]);
  assert.ok(!reviewOnly.store.pr.labels.includes("needs-author"));
  assert.equal(reviewOnly.store.statuses?.[reviewOnly.store.pr.headSha].state, "success");
  assert.deepEqual(readMarker(reviewOnly.store.comments.at(-1)?.body ?? "")?.handoff?.items, []);

  // A later reply by the person after our finding was accepted does not re-gate review-only mode.
  thread.comments.push({ id: 99, author: "sam", body: "Thanks!", createdAt: "" });
  const third = await reviewOnly.run();
  assert.equal(third.deferred, 0);
  assert.ok(!reviewOnly.store.pr.labels.includes("needs-author"));
  assert.equal(reviewOnly.store.statuses?.[reviewOnly.store.pr.headSha].state, "success");
});
