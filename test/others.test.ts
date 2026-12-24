import "./scratch.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { decisionMakers } from "../src/decisions.ts";
import type { Comment } from "../src/forge.ts";
import { compose, readMarker } from "../src/markers.ts";
import { describe, status } from "../src/loop.ts";
import { MemoryForge, type Store } from "../src/memory.ts";
import type { Answer } from "../src/schemas.ts";
import { openDecision } from "../src/status.ts";
import {
  authorCommits,
  finding,
  fix,
  git,
  key,
  reply,
  seedFinding,
  setup,
  verdict,
} from "./harness.ts";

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

test("the author's explicit rejection settles our finding without a fixer or a later reopening", async () => {
  const env = setup(
    {},
    {
      seed(store) {
        store.pr.labels = ["autoreview", "needs-author"];
        seedFinding(store);
        store.threads[0].comments.push({
          id: 3,
          author: "Kurt",
          body: "Works as intended.",
          createdAt: "",
        });
      },
    },
  );
  await env.run();
  assert.equal(env.store.threads[0].resolved, true);
  assert.ok(!env.store.pr.labels.includes("needs-author"));
  authorCommits(env, "n * 3");
  await env.run();
  assert.equal(env.calls.verify, 0);
  assert.match(env.reviews[1], /Works as intended/);
});

test("an author rejection leaves others' threads and a current CI deferral alone", async () => {
  const env = setup(
    {},
    {
      seed(store) {
        store.pr.labels = ["autoreview", "needs-author"];
        seedFinding(store);
        const rejection = { author: "kurt", body: "Works as intended!" };
        store.threads[0].comments.push({ id: 3, createdAt: "", ...rejection });
        seedThread(store, [fromPerson, rejection]);
        store.comments.push({
          id: 4,
          author: "fixer-bot",
          createdAt: "",
          body: compose("CI", "Checks failed.", {
            role: "fixer",
            kind: "ci-fix",
            head: store.pr.headSha,
            deferred: true,
          }),
        });
      },
    },
  );
  assert.equal((await env.run()).deferred, 1);
  assert.deepEqual(
    env.store.threads.map((t) => t.resolved),
    [true, false],
  );
  assert.ok(env.store.pr.labels.includes("needs-author"));
  assert.deepEqual(readMarker(env.store.comments.at(-1)?.body ?? "")?.handoff?.items, [
    { kind: "ci", commentId: 4 },
  ]);
  assert.equal(env.store.statuses?.[env.store.pr.headSha].state, "failure");
  assert.ok((await env.run()).skipped);
});

test("an authorized human's manual resolution clears a stale handoff on the same head", async () => {
  const env = setup(
    { review: [{ summary: "One issue", findings: [finding] }] },
    {
      decisionMakers: decisionMakers("owner, Alternate"),
      seed(store) {
        store.pr.labels = ["autoreview"];
      },
    },
  );
  await env.run();
  assert.ok(env.store.pr.labels.includes("needs-author"));
  const thread = env.store.threads[0];
  thread.comments.push({
    id: 4,
    author: "alternate",
    body: "We want the existing behavior.",
    createdAt: "",
  });
  thread.resolved = true;
  thread.resolvedBy = "Alternate";
  await env.run();
  assert.ok(!env.store.pr.labels.includes("needs-author"));
  assert.deepEqual(readMarker(env.store.comments.at(-1)?.body ?? "")?.handoff?.items, []);
  assert.equal(env.store.statuses?.[env.store.pr.headSha].state, "success");
  assert.ok((await env.run()).skipped);
  authorCommits(env, "n * 3");
  await env.run();
  assert.equal(env.calls.verify, 0);
});

test("answering a resolved decision on the same head clears author-review once, unless CI still has one", async () => {
  const decision = { chose: "Clamp to MAX.", alternative: "Throw on overflow." };
  for (const body of ["Looks good.", "Works as intended."]) {
    const env = setup({
      review: [{ summary: "One issue", findings: [finding] }],
      fix: [(dir) => ({ ...fix("Math.min(n * 2, MAX)")(dir), decision })],
      verify: [verdict("resolved")],
    });
    const first = await env.run();
    assert.equal(first.decided, 1);
    assert.ok(env.store.pr.labels.includes("author-review"));
    assert.ok(!env.store.pr.labels.includes("needs-author"));
    env.store.pr.headSha = first.commits[0];

    env.store.threads[0].comments.push({ id: 99, author: "kurt", body, createdAt: "" });
    const refreshed = await env.run();
    assert.equal(refreshed.skipped, undefined);
    assert.equal(refreshed.decided, 0);
    assert.ok(!env.store.pr.labels.includes("author-review"));
    const summary = env.store.comments.at(-1)?.body ?? "";
    assert.match(summary, /1 resolved, 0 for the author\./);
    assert.doesNotMatch(summary, /Decided for you, to review/);

    const posted = env.store.comments.length;
    assert.ok((await env.run()).skipped);
    assert.equal(env.store.comments.length, posted);
  }

  // A CI decision posted after the summary needs one update and keeps author-review.
  const ciEnv = setup(
    {},
    {
      seed(store) {
        store.pr.labels = ["autoreview", "autofix", "author-review"];
        seedFinding(store);
        store.threads[0].resolved = true;
        store.threads[0].comments.push(
          {
            id: 3,
            author: "fixer-bot",
            body: compose("x", "Clamped.", { role: "fixer", kind: "answer", decision }),
            createdAt: "",
          },
          { id: 4, author: "kurt", body: "Works as intended.", createdAt: "" },
        );
        store.comments.push(
          {
            id: 5,
            author: "reviewer-bot",
            createdAt: "",
            body: compose("Summary", "Done.", {
              role: "reviewer",
              kind: "summary",
              head: store.pr.headSha,
              baseRef: store.pr.baseRef,
            }),
          },
          {
            id: 6,
            author: "fixer-bot",
            createdAt: "",
            body: compose("CI", "Pinned test seed.", {
              role: "fixer",
              kind: "ci-fix",
              head: store.pr.headSha,
              decision,
            }),
          },
        );
      },
    },
  );
  const recovered = await ciEnv.run();
  assert.equal(recovered.skipped, undefined);
  assert.equal(recovered.decided, 1);
  assert.match(ciEnv.store.comments.at(-1)?.body ?? "", /CI checks: Clamp to MAX\./);
  assert.ok((await ciEnv.run()).skipped);
  assert.ok(ciEnv.store.pr.labels.includes("author-review"));
});

test("acknowledging one of two resolved decisions refreshes the summary once and keeps author-review", async () => {
  const firstDecision = { chose: "Clamp to MAX.", alternative: "Throw on overflow." };
  const secondDecision = { chose: "Keep the export name.", alternative: "Rename the helper." };
  const second = { ...finding, line: 1, body: "Rename it." };
  const env = setup({
    review: [{ summary: "Two issues", findings: [finding, second] }],
    fix: [
      () => ({ ...reply(), decision: firstDecision }),
      () => ({ ...reply(), decision: secondDecision }),
    ],
    verify: [verdict("resolved")],
  });
  const first = await env.run();
  assert.equal(first.decided, 2);
  assert.ok(env.store.pr.labels.includes("author-review"));
  assert.deepEqual(readMarker(env.store.comments.at(-1)?.body ?? "")?.decisions, [
    { kind: "thread", commentId: env.store.threads[0].comments[0].id },
    { kind: "thread", commentId: env.store.threads[1].comments[0].id },
  ]);
  assert.ok((await env.run()).skipped);

  env.store.threads[0].comments.push({
    id: 99,
    author: "kurt",
    body: "Looks good.",
    createdAt: "",
  });
  const refreshed = await env.run();
  assert.equal(refreshed.skipped, undefined);
  assert.equal(refreshed.decided, 1);
  assert.ok(env.store.pr.labels.includes("author-review"));
  const updated = env.store.comments.at(-1)?.body ?? "";
  assert.match(updated, /2 resolved \(1 decided for you to review\), 0 for the author\./);
  assert.doesNotMatch(updated, /Clamp to MAX\./);
  assert.match(updated, /Keep the export name\./);
  assert.deepEqual(readMarker(updated)?.decisions, [
    { kind: "thread", commentId: env.store.threads[1].comments[0].id },
  ]);

  const posted = env.store.comments.length;
  assert.ok((await env.run()).skipped);
  assert.equal(env.store.comments.length, posted);
  assert.ok(env.store.pr.labels.includes("author-review"));

  env.store.threads[1].comments.push({ id: 100, author: "kurt", body: "Fine too.", createdAt: "" });
  const cleared = await env.run();
  assert.equal(cleared.skipped, undefined);
  assert.equal(cleared.decided, 0);
  assert.ok(!env.store.pr.labels.includes("author-review"));
  const finalSummary = env.store.comments.at(-1)?.body ?? "";
  assert.match(finalSummary, /2 resolved, 0 for the author\./);
  assert.doesNotMatch(finalSummary, /Decided for you, to review/);
  assert.equal(readMarker(finalSummary)?.decisions, undefined);

  const afterClear = env.store.comments.length;
  assert.ok((await env.run()).skipped);
  assert.equal(env.store.comments.length, afterClear);
});

test("a retry after a failed decision-label write reconciles the label without duplicating the summary", async (t) => {
  const decision = { chose: "Clamp to MAX.", alternative: "Throw on overflow." };
  const { store, calls, run } = setup({
    review: [{ summary: "One issue", findings: [finding] }],
    fix: [() => ({ ...reply(), decision })],
    verify: [verdict("resolved")],
  });
  const head = store.pr.headSha;
  const originalAddLabel = MemoryForge.prototype.addLabel;
  let failLabel = true;
  t.mock.method(
    MemoryForge.prototype,
    "addLabel",
    async function (this: MemoryForge, number: number, name: string) {
      if (failLabel && name === "author-review") {
        failLabel = false;
        throw new Error("502 Bad Gateway");
      }
      return originalAddLabel.call(this, number, name);
    },
  );
  await assert.rejects(run(), /502 Bad Gateway/);
  const published = store.comments.at(-1);
  assert.equal(readMarker(published?.body ?? "")?.kind, "summary");
  assert.ok(!store.pr.labels.includes("author-review"));
  assert.equal(store.statuses?.[head].state, "error");

  const recovered = await run();
  assert.deepEqual(calls, { review: 1, fix: 1, verify: 1 });
  assert.ok(recovered.skipped);
  assert.equal(recovered.decided, 1);
  assert.equal(store.comments.at(-1), published);
  assert.ok(store.pr.labels.includes("author-review"));
  assert.equal(store.statuses?.[head].state, "success");
});

test("the reviewer and fixer see author guidance, not bot posts or other reviewers as decisions", async () => {
  const check = (task: string) => {
    assert.match(task, /Keep the old API/);
    assert.match(task, /No extra dependency/);
    assert.match(task, /Keep the public signature/);
    assert.doesNotMatch(task, /Robot request|Outside request/);
  };
  const env = setup(
    {
      fix: [
        (_, task) => {
          check(task);
          return reply();
        },
      ],
      verify: [
        (keys, task) => {
          check(task);
          return verdict("resolved")(keys);
        },
      ],
    },
    {
      decisionMakers: ["owner"],
      seed(store) {
        seedFinding(store);
        store.threads[0].comments.push({
          id: 4,
          author: "owner",
          body: "Keep the old API",
          createdAt: "",
        });
        store.comments.push(
          { id: 5, author: "kurt", body: "No extra dependency", createdAt: "" },
          { id: 6, author: "owner", body: "## 🤖 Robot request", createdAt: "" },
          { id: 7, author: "kurt", body: "Robot request", bot: true, createdAt: "" },
          { id: 8, author: "other", body: "Outside request", createdAt: "" },
        );
        store.reviews.push(
          { id: 9, author: "owner", body: "Keep the public signature", createdAt: "" },
          { id: 10, author: "kurt", body: "🤖 Robot request", createdAt: "" },
          { id: 11, author: "owner", body: "Robot request", bot: true, createdAt: "" },
          { id: 12, author: "other", body: "Outside request", createdAt: "" },
        );
      },
    },
  );
  await env.run();
  check(env.reviews[0]);
});

test("an outsider or automated comment cannot dismiss a finding", async () => {
  for (const comment of [
    { author: "someone" },
    { author: "kurt", bot: true },
    { author: "kurt", body: "🤖 Works as intended" },
  ]) {
    const env = setup(
      {},
      {
        seed(store) {
          store.pr.labels = ["autoreview"];
          seedFinding(store);
          store.threads[0].comments.push({
            id: 3,
            body: "Works as intended",
            createdAt: "",
            ...comment,
          });
        },
      },
    );
    assert.equal((await env.run()).deferred, 1);
    assert.equal(env.store.threads[0].resolved, false);
  }
});

test("a shared-login automated thread post stays a bot in descriptions, mentions, resolution and decisions", async () => {
  const automated = { author: "kurt", body: "🤖 External fixer\n\nWorks as intended." };
  const decision = { chose: "Clamp to MAX.", alternative: "Throw on overflow." };
  const fixTasks: string[] = [];

  // In a finding thread, the automated post is described as a bot with its 🤖 header intact,
  // excluded from human decisions, and not @-mentioned on deferral
  const replyEnv = setup(
    {
      fix: [
        (_, task) => {
          fixTasks.push(task);
          return { action: "defer", body: "Needs human input." };
        },
      ],
    },
    {
      seed(store) {
        seedFinding(store);
        store.threads[0].comments.push({ id: 3, createdAt: "", ...automated });
      },
    },
  );
  await replyEnv.run();
  assert.match(fixTasks[0], /\*\*kurt \(a bot\):\*\*\n\n🤖 External fixer\n\nWorks as intended\./);
  assert.match(fixTasks[0], /## Human decisions[\s\S]*\(none\)/);
  assert.doesNotMatch(replyEnv.store.threads[0].comments.at(-1)?.body ?? "", /@kurt/);

  // A thread opened by a shared-login automated post is resolved like a bot's thread
  const openerEnv = setup(
    { fix: [fix("Math.min(n * 2, MAX)")], verify: [verdict("resolved")] },
    seeded(["autoreview", "autofix"], [automated]),
  );
  const openerOutcome = await openerEnv.run();
  assert.equal(openerOutcome.resolved, 1);
  assert.equal(openerEnv.store.threads[0].resolved, true);

  // Automated replies after a decision don't mark it reviewed; a human reply does
  const resolved = {
    id: "2",
    key,
    path: "a.ts",
    line: 2,
    side: "new" as const,
    resolved: true,
    comments: [
      {
        id: 1,
        author: "reviewer-bot",
        body: compose("x", "Overflow.", { role: "reviewer", kind: "finding" }),
        createdAt: "",
      },
      {
        id: 2,
        author: "fixer-bot",
        body: compose("x", "Clamped.", { role: "fixer", kind: "answer", decision }),
        createdAt: "",
      },
      { id: 3, createdAt: "", ...automated },
      { id: 4, author: "lint-bot[bot]", bot: true, body: "Checked.", createdAt: "" },
    ],
  };
  assert.deepEqual(openDecision(resolved), decision);
  assert.match(
    describe(resolved),
    /\*\*kurt \(a bot\):\*\*\n\n🤖 External fixer\n\nWorks as intended\./,
  );
  resolved.comments.push({ id: 5, author: "kurt", body: "Looks good.", createdAt: "" });
  assert.equal(openDecision(resolved), undefined);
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

test("an author reply arriving during review is reconciled before fixing", async () => {
  const deferred = compose("x", "Your call.", { role: "fixer", kind: "answer", deferred: true });
  const fixTasks: string[] = [];
  const verifyTasks: string[] = [];
  const newFinding = { ...finding, line: 1, body: "Rename grow." };
  const closed = setup(
    {
      review: [{ summary: "One new issue.", findings: [newFinding] }],
      fix: [
        (_, task) => {
          fixTasks.push(task);
          return reply();
        },
      ],
      verify: [
        (keys, task) => {
          verifyTasks.push(task);
          return verdict("resolved")(keys);
        },
      ],
    },
    {
      seed(store) {
        store.pr.labels = ["autoreview", "autofix", "needs-author"];
        seedFinding(store);
        store.threads[0].comments.push({
          id: 3,
          author: "fixer-bot",
          body: deferred,
          createdAt: "",
        });
      },
    },
  );
  const reviewClosed = closed.agents.review;
  closed.agents.review = async (task) => {
    closed.store.threads[0].comments.push({
      id: 4,
      author: "kurt",
      body: "Works as intended.",
      createdAt: "2026-01-01T00:00:01Z",
    });
    return reviewClosed(task);
  };
  await closed.run();
  assert.deepEqual([closed.calls.fix, closed.calls.verify], [1, 1]);
  assert.equal(closed.store.threads[0].resolved, true);
  assert.equal(closed.store.threads[0].comments.at(-1)?.body, "Works as intended.");
  assert.equal(closed.store.threads[1].resolved, true);
  assert.ok(!closed.store.pr.labels.includes("needs-author"));
  assert.match(fixTasks[0], /## Human decisions[\s\S]*Works as intended\./);
  assert.match(verifyTasks[0], /## Human decisions[\s\S]*Works as intended\./);

  // A non-shortcut author reply arriving during review reaches the fixer and verifier as guidance
  const guidedFixTasks: string[] = [];
  const guidedVerifyTasks: string[] = [];
  const guided = setup(
    {
      review: [{ summary: "Looks fine.", findings: [] }],
      fix: [
        (_, task) => {
          guidedFixTasks.push(task);
          return reply();
        },
      ],
      verify: [
        (keys, task) => {
          guidedVerifyTasks.push(task);
          return verdict("resolved")(keys);
        },
      ],
    },
    {
      seed(store) {
        seedFinding(store);
        store.threads[0].comments.push({
          id: 3,
          author: "fixer-bot",
          body: deferred,
          createdAt: "",
        });
      },
    },
  );
  const reviewGuided = guided.agents.review;
  guided.agents.review = async (task) => {
    guided.store.threads[0].comments.push({
      id: 4,
      author: "kurt",
      body: "Keep doubling as is; just document the limit.",
      createdAt: "2026-01-01T00:00:02Z",
    });
    return reviewGuided(task);
  };
  await guided.run();
  assert.deepEqual([guided.calls.fix, guided.calls.verify], [1, 1]);
  assert.match(guidedFixTasks[0], /## Human decisions[\s\S]*Keep doubling as is; just document/);
  assert.match(guidedVerifyTasks[0], /## Human decisions[\s\S]*Keep doubling as is; just document/);

  // An author reply arriving while fixing an earlier thread resolves the later thread before fixing
  const between = setup({
    review: [{ summary: "Two issues.", findings: [newFinding, finding] }],
    fix: [reply],
    verify: [verdict("resolved")],
  });
  const fixBetween = between.agents.fix;
  between.agents.fix = async (task) => {
    between.store.threads[1].comments.push({
      id: 99,
      author: "kurt",
      body: "Works as intended.",
      createdAt: "2026-01-01T00:00:03Z",
    });
    return fixBetween(task);
  };
  await between.run();
  assert.deepEqual([between.calls.fix, between.calls.verify], [1, 1]);
  assert.equal(between.store.threads[0].resolved, true);
  assert.equal(between.store.threads[1].resolved, true);
  assert.equal(between.store.threads[1].comments.at(-1)?.body, "Works as intended.");
});

test("an author rejection during an active fixer, verifier or recheck call discards stale output", async () => {
  // Rejection during an active fix discards unpublished edits without pushing or displacing it
  const duringFix = setup(
    {
      review: [{ summary: "One issue.", findings: [finding] }],
      fix: [fix("Math.min(n * 2, MAX)")],
    },
    { seed: (store) => (store.pr.labels = ["autoreview", "autofix"]) },
  );
  const runFix = duringFix.agents.fix;
  duringFix.agents.fix = async (task, deny) => {
    const answer = await runFix(task, deny);
    duringFix.store.threads[0].comments.push({
      id: 99,
      author: "kurt",
      body: "Works as intended.",
      createdAt: "2026-01-01T00:00:01Z",
    });
    return answer;
  };
  const fixOutcome = await duringFix.run();
  assert.deepEqual([duringFix.calls.fix, duringFix.calls.verify], [1, 0]);
  assert.deepEqual(fixOutcome.commits, []);
  assert.equal(git(duringFix.work, "status", "--porcelain"), "");
  assert.match(git(duringFix.work, "show", "HEAD:a.ts"), /return n \* 2;/);
  assert.equal(duringFix.store.threads[0].resolved, true);
  assert.equal(duringFix.store.threads[0].comments.at(-1)?.body, "Works as intended.");

  // Rejection during an active verify skips the stale follow-up verdict and avoids another round
  const duringVerify = setup({
    review: [{ summary: "One issue.", findings: [finding] }],
    fix: [reply],
    verify: [verdict("follow-up")],
  });
  const runVerify = duringVerify.agents.verify;
  duringVerify.agents.verify = async (task, keys) => {
    const verification = await runVerify(task, keys);
    duringVerify.store.threads[0].comments.push({
      id: 99,
      author: "kurt",
      body: "Works as intended.",
      createdAt: "2026-01-01T00:00:02Z",
    });
    return verification;
  };
  await duringVerify.run();
  assert.deepEqual([duringVerify.calls.fix, duringVerify.calls.verify], [1, 1]);
  assert.equal(duringVerify.store.threads[0].resolved, true);
  assert.equal(duringVerify.store.threads[0].comments.at(-1)?.body, "Works as intended.");

  // Rejection during an active recheck prevents reopening an early-closed finding
  const duringRecheck = setup(
    {
      review: [
        { summary: "One issue.", findings: [finding] },
        { summary: "Fine.", findings: [] },
      ],
      verify: [verdict("follow-up")],
    },
    { seed: (store) => (store.pr.labels = ["autoreview"]) },
  );
  await duringRecheck.run();
  duringRecheck.store.threads[0].resolved = true;
  duringRecheck.store.threads[0].resolvedBy = "outside-bot";
  authorCommits(duringRecheck, "n * 3");
  const runRecheck = duringRecheck.agents.verify;
  duringRecheck.agents.verify = async (task, keys) => {
    const verification = await runRecheck(task, keys);
    duringRecheck.store.threads[0].comments.push({
      id: 99,
      author: "kurt",
      body: "Works as intended.",
      createdAt: "2026-01-01T00:00:03Z",
    });
    return verification;
  };
  await duringRecheck.run();
  assert.equal(duringRecheck.calls.verify, 1);
  assert.equal(duringRecheck.store.threads[0].resolved, true);
  assert.equal(duringRecheck.store.threads[0].comments.at(-1)?.body, "Works as intended.");
});

test("settling the last pending answer before verify still reviews the round's pushed diff", async () => {
  const second = { ...finding, line: 1, body: "Rename grow." };
  const env = setup({
    review: [
      { summary: "Two issues.", findings: [finding, second] },
      {
        summary: "Unverified round diff.",
        findings: [
          { ...finding, line: 3, severity: "major", body: "Zero fallback breaks callers." },
          { ...finding, line: 3, severity: "nit", body: "Round-two nit." },
          { ...finding, line: 5, severity: "major", body: "Context line." },
        ],
      },
    ],
    fix: [
      fix("n > 0\n    ? n * 2\n    : 0"),
      () => ({ action: "defer", body: "Needs human input." }),
      reply,
    ],
    verify: [verdict("resolved")],
  });
  env.store.liveDiff = async () => git(env.origin, "diff", "main...ferns");

  const runFix = env.agents.fix;
  let fixCalls = 0;
  env.agents.fix = async (task, deny) => {
    fixCalls++;
    const answer = await runFix(task, deny);
    if (fixCalls === 2) {
      env.store.threads[0].comments.push({
        id: 99,
        author: "kurt",
        body: "Works as intended.",
        createdAt: "2026-01-01T00:00:01Z",
      });
    }
    return answer;
  };

  const outcome = await env.run();
  assert.deepEqual(env.calls, { review: 2, fix: 3, verify: 1 });
  assert.equal(outcome.commits.length, 1);
  assert.deepEqual([outcome.resolved, outcome.deferred], [2, 1]);
  assert.match(env.reviews[1], /\? n \* 2/);
  assert.match(env.reviews[1], /## Human decisions[\s\S]*Works as intended\./);
  assert.deepEqual(
    env.store.threads.map((thread) => [thread.line, status(thread)]),
    [
      [2, "resolved"],
      [1, "deferred"],
      [3, "resolved"],
    ],
  );
  assert.equal(env.store.threads[0].comments.at(-1)?.body, "Works as intended.");
  const fallbackReview = env.store.comments
    .map((comment) => readMarker(comment.body))
    .filter((marker) => marker?.kind === "review")
    .at(-1);
  assert.equal(fallbackReview?.head, outcome.commits[0]);
  const summary = env.store.comments.at(-1)?.body ?? "";
  assert.match(summary, /Nonblocking review notes:[\s\S]*Round-two nit\./);
  assert.doesNotMatch(summary, /Context line\./);
});
