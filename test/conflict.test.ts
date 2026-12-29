import "./scratch.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AgentTimeoutError } from "../src/agent.ts";
import { Checkout } from "../src/git.ts";
import { compose, readMarker } from "../src/markers.ts";
import { git, setup } from "./harness.ts";

const TARGET = "a.ts";

/** Advance `main` with a commit that conflicts with the PR branch's change to `TARGET`. */
function createBaseConflict(
  work: string,
  store: { pr: { baseSha: string; headSha: string } },
): string {
  const head = store.pr.headSha;
  git(work, "checkout", "--quiet", "main");
  writeFileSync(join(work, TARGET), "export function grow(n) {\n  return n + n;\n}\n");
  git(work, "add", TARGET);
  git(work, "commit", "--quiet", "-m", "Main changes grow");
  const baseSha = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "main");
  git(work, "checkout", "--quiet", "--detach", head);
  store.pr.baseSha = baseSha;
  return baseSha;
}

test("resolves a merge conflict in a two-parent merge commit and reviews the resolution in the same run", async () => {
  const { store, work, calls, run } = setup(
    {
      fix: [
        (dir, task) => {
          assert.match(task, /merge conflicts/i);
          assert.match(task, new RegExp(TARGET));
          // Confirm Git left real conflict markers in the working tree
          const text = readFileSync(join(dir, TARGET), "utf8");
          assert.match(text, /^<{7} /m);
          writeFileSync(join(dir, TARGET), "export function grow(n) {\n  return n * 2;\n}\n");
          return {
            action: "fix",
            body: "Merged main and kept the multiplication implementation.",
            commit: "Merge main and resolve grow conflict",
          };
        },
      ],
      review: [{ summary: "Conflict resolution looks clean.", findings: [] }],
    },
    { config: { checks: ["grep -q 'return n \\* 2' a.ts"] } },
  );
  const startHead = store.pr.headSha;
  const baseSha = createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(calls.fix, 1);
  assert.equal(calls.review, 1);
  assert.equal(outcome.deferred, 0);
  assert.equal(outcome.commits.length, 1);

  const merged = outcome.commits[0];
  const checkout = new Checkout(work);
  assert.deepEqual(await checkout.parents(merged), [startHead, baseSha]);
  assert.equal(await checkout.isOwn(merged), true);
  assert.equal(await checkout.merging(), false);
  assert.equal(store.statuses?.[merged].state, "success");

  const conflictComment = store.comments.find(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.ok(conflictComment);
  assert.deepEqual(readMarker(conflictComment.body), {
    role: "fixer",
    kind: "conflict-fix",
    value: "fix",
    head: merged,
  });

  const summary = readMarker(store.comments.at(-1)?.body ?? "");
  assert.equal(summary?.kind, "summary");
  assert.equal(summary?.head, merged);
  assert.deepEqual(summary?.handoff?.items, []);
  assert.ok(!store.pr.labels.includes("needs-author"));
});

test("retries once when conflict markers remain, then commits cleanly", async () => {
  const { store, work, calls, run } = setup({
    fix: [
      () => ({
        action: "fix",
        body: "Forgot to remove markers.",
        commit: "Merge main",
      }),
      (dir, task) => {
        assert.match(task, /Conflict markers still remain/);
        writeFileSync(join(dir, TARGET), "export function grow(n) {\n  return n * 2;\n}\n");
        return {
          action: "fix",
          body: "Removed remaining conflict markers.",
          commit: "Merge main cleanly",
        };
      },
    ],
    review: [{ summary: "Clean.", findings: [] }],
  });
  const startHead = store.pr.headSha;
  const baseSha = createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(calls.fix, 2);
  assert.equal(outcome.commits.length, 1);
  const checkout = new Checkout(work);
  assert.deepEqual(await checkout.parents(outcome.commits[0]), [startHead, baseSha]);
});

test("defers and aborts the merge when checks keep failing", async () => {
  const { store, work, calls, run } = setup(
    {
      fix: [
        (dir) => {
          writeFileSync(join(dir, TARGET), "export function grow(n) {\n  return 0;\n}\n");
          return { action: "fix", body: "First try.", commit: "Merge main" };
        },
        (dir) => {
          writeFileSync(join(dir, TARGET), "export function grow(n) {\n  return 1;\n}\n");
          return { action: "fix", body: "Second try.", commit: "Merge main" };
        },
      ],
      review: [{ summary: "Clean.", findings: [] }],
    },
    { config: { checks: ["grep -q 'return n \\* 2' a.ts"] } },
  );
  const startHead = store.pr.headSha;
  createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(calls.fix, 2);
  assert.equal(outcome.commits.length, 0);
  assert.equal(outcome.deferred, 1);

  const checkout = new Checkout(work);
  assert.equal(await checkout.head(), startHead);
  assert.equal(await checkout.merging(), false);
  assert.equal(await checkout.dirty(), false);

  const conflictComment = store.comments.find(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.ok(conflictComment);
  assert.equal(readMarker(conflictComment.body)?.deferred, true);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "failure");
  assert.deepEqual(readMarker(store.comments.at(-1)?.body ?? "")?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [{ kind: "conflict", commentId: conflictComment.id }],
  });
});

test("treats a conflict deferral or reply as needs-author and skips idle reruns on the same head", async () => {
  const { store, work, calls, run } = setup({
    fix: [() => ({ action: "defer", body: "Main and this PR disagree on grow's formula." })],
    review: [{ summary: "Reviewed.", findings: [] }],
  });
  const startHead = store.pr.headSha;
  createBaseConflict(work, store);

  const first = await run();
  assert.equal(calls.fix, 1);
  assert.equal(first.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "failure");

  const second = await run();
  assert.equal(calls.fix, 1);
  assert.ok(second.skipped);
});

test("caps consecutive conflict merges at two and defers the third without calling the fixer", async () => {
  const { store, work, calls, run } = setup({
    fix: [() => ({ action: "fix", body: "Should not run.", commit: "Merge" })],
    review: [{ summary: "Reviewed.", findings: [] }],
  });
  const checkout = new Checkout(work);
  // Two consecutive own commits recorded as previous conflict-fix merges
  writeFileSync(join(work, TARGET), "export function grow(n) {\n  return n * 2; // 1\n}\n");
  const firstMerge = await checkout.commitAll("ferns: First merge");
  assert.ok(firstMerge);
  writeFileSync(join(work, TARGET), "export function grow(n) {\n  return n * 2; // 2\n}\n");
  const secondMerge = await checkout.commitAll("ferns: Second merge");
  assert.ok(secondMerge);
  git(work, "push", "--quiet", "origin", `${secondMerge}:refs/heads/ferns`);
  store.pr.headSha = secondMerge;
  store.comments.push(
    {
      id: 10,
      author: "fixer",
      body: compose("Fixer", "Merged 1.", {
        role: "fixer",
        kind: "conflict-fix",
        value: "fix",
        head: firstMerge,
      }),
      createdAt: "",
    },
    {
      id: 11,
      author: "fixer",
      body: compose("Fixer", "Merged 2.", {
        role: "fixer",
        kind: "conflict-fix",
        value: "fix",
        head: secondMerge,
      }),
      createdAt: "",
    },
  );
  // Add a third own commit so head doesn't match marker #11 directly, then conflict with main
  writeFileSync(join(work, TARGET), "export function grow(n) {\n  return n * 2; // 3\n}\n");
  const thirdHead = await checkout.commitAll("ferns: Tweak");
  assert.ok(thirdHead);
  git(work, "push", "--quiet", "origin", `${thirdHead}:refs/heads/ferns`);
  store.pr.headSha = thirdHead;
  createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(calls.fix, 0);
  assert.equal(outcome.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
});

test("defers cleanly if the fixer aborts the merge behind the loop's back", async () => {
  const { store, work, run } = setup({
    fix: [
      (dir) => {
        git(dir, "merge", "--abort");
        return { action: "fix", body: "Aborted it.", commit: "Oops" };
      },
    ],
    review: [{ summary: "Clean.", findings: [] }],
  });
  const startHead = store.pr.headSha;
  createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(outcome.commits.length, 0);
  assert.equal(outcome.deferred, 1);
  const checkout = new Checkout(work);
  assert.equal(await checkout.head(), startHead);
  assert.equal(await checkout.merging(), false);
  assert.ok(store.pr.labels.includes("needs-author"));
});

test("fixConflicts: false skips conflict resolution", async () => {
  const { store, work, calls, run } = setup(
    {
      fix: [() => ({ action: "fix", body: "Should not run.", commit: "Merge" })],
      review: [{ summary: "Clean.", findings: [] }],
    },
    { config: { fixConflicts: false } },
  );
  createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(calls.fix, 0);
  assert.equal(outcome.commits.length, 0);
  assert.equal(outcome.deferred, 0);
});

test("a judgement call during conflict resolution labels author-review", async () => {
  const { store, work, run } = setup({
    fix: [
      (dir) => {
        writeFileSync(join(dir, TARGET), "export function grow(n) {\n  return n * 2;\n}\n");
        return {
          action: "fix",
          body: "Kept multiplication.",
          commit: "Merge main",
          decision: {
            chose: "Kept n * 2 from this PR.",
            alternative: "Use n + n from main.",
          },
        };
      },
    ],
    review: [{ summary: "Clean.", findings: [] }],
  });
  createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(outcome.decided, 1);
  assert.ok(store.pr.labels.includes("author-review"));
  assert.match(store.comments.at(-1)?.body ?? "", /Merge conflicts: Kept n \* 2/);
});

test("a fixer timeout during conflict resolution aborts the merge and defers to the author", async () => {
  const { store, work, run } = setup({
    fix: [
      () => {
        throw new AgentTimeoutError("fixer timed out");
      },
    ],
    review: [{ summary: "Clean.", findings: [] }],
  });
  const startHead = store.pr.headSha;
  createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(outcome.commits.length, 0);
  assert.equal(outcome.deferred, 1);
  const checkout = new Checkout(work);
  assert.equal(await checkout.head(), startHead);
  assert.equal(await checkout.merging(), false);
  assert.equal(await checkout.dirty(), false);
  assert.ok(store.pr.labels.includes("needs-author"));
});
