/** Observe the bare origin and thread markers while a round is still in progress. */
import "./scratch.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Checkout } from "../src/git.ts";
import { status } from "../src/loop.ts";
import { readMarker } from "../src/markers.ts";
import { MemoryForge } from "../src/memory.ts";
import { ownPush } from "../src/trigger.ts";
import { finding, fix, git, key, reply, seedFinding, setup, verdict } from "./harness.ts";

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
  assert.equal(store.statuses?.[published[1]].state, "success");
  assert.equal(readMarker(store.comments.at(-1)?.body ?? "")?.head, published[1]);
  for (const sha of published) {
    assert.equal(await ownPush(new Checkout(work), sha, { event: "synchronize", sha }), true);
  }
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
  const outcome = await run();
  assert.match(outcome.stopped ?? "", /ferns moved/);
  assert.equal(git(origin, "log", "-1", "--format=%s", "ferns"), "Theirs");
  const first = git(origin, "rev-parse", "ferns^");
  assert.deepEqual(outcome.commits, [first]);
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
