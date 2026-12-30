import "./scratch.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentTimeoutError } from "../src/agent.ts";
import { conflictResolution } from "../src/conflict.ts";
import { Checkout } from "../src/git.ts";
import { compose, readMarker } from "../src/markers.ts";
import { followCheckout } from "../src/memory.ts";
import { ownPush } from "../src/trigger.ts";
import { fix, git, seedFinding, setup, verdict } from "./harness.ts";

const TARGET = "a.ts";

/** Advance `main` with a commit that conflicts with the PR branch's change to `TARGET`. */
function createBaseConflict(
  work: string,
  store: { pr: { baseSha: string; headSha: string } },
  body = "export function grow(n) {\n  return n + n;\n}\n",
): string {
  const head = store.pr.headSha;
  git(work, "checkout", "--quiet", "main");
  writeFileSync(join(work, TARGET), body);
  git(work, "add", TARGET);
  git(work, "commit", "--quiet", "-m", "Main changes grow");
  const baseSha = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "main");
  git(work, "checkout", "--quiet", "--detach", head);
  store.pr.baseSha = baseSha;
  return baseSha;
}

/** Create both a binary conflict (`logo.bin`) and a modify/delete conflict (`obsolete.ts`). */
function createNonTextualConflicts(
  work: string,
  store: { pr: { baseSha: string; headSha: string } },
): { headSha: string; baseSha: string } {
  git(work, "checkout", "--quiet", "main");
  writeFileSync(join(work, "logo.bin"), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(work, "obsolete.ts"), "export const old = 1;\n");
  git(work, "add", "logo.bin", "obsolete.ts");
  git(work, "commit", "--quiet", "-m", "Add shared binary and obsolete file");
  const ancestor = git(work, "rev-parse", "HEAD");

  // PR branch merges the ancestor, then modifies both files
  git(work, "checkout", "--quiet", "ferns");
  git(work, "merge", "--quiet", "--no-ff", ancestor, "-m", "Sync shared files");
  writeFileSync(join(work, "logo.bin"), Buffer.from([0, 1, 2, 99]));
  writeFileSync(join(work, "obsolete.ts"), "export const old = 2;\n");
  git(work, "add", "logo.bin", "obsolete.ts");
  git(work, "commit", "--quiet", "-m", "PR updates logo and obsolete");
  const headSha = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "ferns");

  // Main modifies logo.bin differently and deletes obsolete.ts
  git(work, "checkout", "--quiet", "main");
  writeFileSync(join(work, "logo.bin"), Buffer.from([0, 1, 2, 88]));
  git(work, "rm", "--quiet", "obsolete.ts");
  git(work, "add", "logo.bin");
  git(work, "commit", "--quiet", "-m", "Main updates logo and deletes obsolete");
  const baseSha = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "main");

  git(work, "checkout", "--quiet", "--detach", headSha);
  store.pr.headSha = headSha;
  store.pr.baseSha = baseSha;
  return { headSha, baseSha };
}

test("resolves a merge conflict in a two-parent merge commit and reviews the resolution in the same run", async () => {
  const { store, work, calls, run } = setup(
    {
      fix: [
        (dir, task) => {
          assert.match(task, /merge conflicts/i);
          assert.match(task, new RegExp(TARGET));
          assert.match(task, /git add/);
          // Confirm Git left real conflict markers in the working tree
          const text = readFileSync(join(dir, TARGET), "utf8");
          assert.match(text, /^<{7} /m);
          writeFileSync(join(dir, TARGET), "export function grow(n) {\n  return (n + n) * 2;\n}\n");
          git(dir, "add", TARGET);
          return {
            action: "fix",
            body: "Merged main and combined both implementations.",
            commit: "Merge main and resolve grow conflict",
          };
        },
      ],
      review: [{ summary: "Conflict resolution looks clean.", findings: [] }],
    },
    { config: { checks: ["grep -q 'return (n + n) \\* 2' a.ts"] } },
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
  assert.equal(
    await ownPush(checkout, merged, { event: "synchronize", sha: merged, before: startHead }),
    true,
  );
  assert.equal(
    await ownPush(checkout, merged, { event: "synchronize", sha: merged, before: baseSha }),
    false,
  );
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
        assert.match(task, /Merge resolution is incomplete/);
        assert.match(task, /conflict markers/i);
        writeFileSync(join(dir, TARGET), "export function grow(n) {\n  return (n + n) * 2;\n}\n");
        git(dir, "add", TARGET);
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

test("rejects staged conflict markers, retries once, and defers if they remain", async () => {
  const { store, work, calls, run } = setup({
    fix: [
      (dir) => {
        // Stage the file without removing conflict markers, clearing its unmerged entry
        git(dir, "add", TARGET);
        return { action: "fix", body: "Staged it.", commit: "Merge main" };
      },
      (_dir, task) => {
        assert.match(task, /still contain conflict markers/);
        assert.match(task, new RegExp(TARGET));
        return { action: "fix", body: "Still staged.", commit: "Merge main" };
      },
    ],
    review: [{ summary: "Clean.", findings: [] }],
  });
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
  assert.ok(store.pr.labels.includes("needs-author"));
  const conflictComment = store.comments.find(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.match(conflictComment?.body ?? "", /Conflict markers remained/);
});

test("validates final staged content against HEAD after checks before publication", async () => {
  const { store, work, calls, run } = setup(
    {
      fix: [
        (dir) => {
          writeFileSync(join(dir, TARGET), "export function grow(n) {\n  return 0;\n}\n");
          git(dir, "add", TARGET);
          return { action: "fix", body: "First try.", commit: "Merge main" };
        },
        (dir) => {
          // Make the check pass, but leave conflict markers in a new untracked file
          writeFileSync(join(dir, TARGET), "export function grow(n) {\n  return n * 2;\n}\n");
          writeFileSync(
            join(dir, "extra.ts"),
            "<<<<<<< HEAD\nconst x = 1;\n=======\nconst x = 2;\n>>>>>>> main\n",
          );
          return { action: "fix", body: "Fixed check.", commit: "Merge main" };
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
  assert.ok(store.pr.labels.includes("needs-author"));
  const conflictComment = store.comments.find(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.match(conflictComment?.body ?? "", /extra\.ts.*after checks/);
});

test("requires explicit resolution of untouched binary and modify/delete conflicts", async () => {
  const { store, work, calls, run } = setup({
    fix: [
      () => ({
        action: "fix",
        body: "Left non-textual conflicts untouched.",
        commit: "Merge main",
      }),
      (_dir, task) => {
        assert.match(task, /still unmerged in the index/);
        assert.match(task, /logo\.bin/);
        assert.match(task, /obsolete\.ts/);
        return {
          action: "fix",
          body: "Still did not stage resolutions.",
          commit: "Merge main",
        };
      },
    ],
    review: [{ summary: "Clean.", findings: [] }],
  });
  const { headSha } = createNonTextualConflicts(work, store);

  const outcome = await run();
  assert.equal(calls.fix, 2);
  assert.equal(outcome.commits.length, 0);
  assert.equal(outcome.deferred, 1);

  const checkout = new Checkout(work);
  assert.equal(await checkout.head(), headSha);
  assert.equal(await checkout.merging(), false);
  assert.equal(await checkout.dirty(), false);
  assert.ok(store.pr.labels.includes("needs-author"));
  const conflictComment = store.comments.find(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.match(conflictComment?.body ?? "", /Unmerged index entries remained/);
});

test("commits binary and modify/delete conflicts once explicitly resolved in the index", async () => {
  const { store, work, calls, run } = setup({
    fix: [
      (dir) => {
        git(dir, "checkout", "--theirs", "logo.bin");
        git(dir, "add", "logo.bin");
        git(dir, "rm", "--quiet", "obsolete.ts");
        return {
          action: "fix",
          body: "Took main's logo and deletion of obsolete.ts.",
          commit: "Merge main and resolve non-textual conflicts",
        };
      },
    ],
    review: [{ summary: "Clean.", findings: [] }],
  });
  const { headSha, baseSha } = createNonTextualConflicts(work, store);

  const outcome = await run();
  assert.equal(calls.fix, 1);
  assert.equal(outcome.deferred, 0);
  assert.equal(outcome.commits.length, 1);

  const checkout = new Checkout(work);
  assert.deepEqual(await checkout.parents(outcome.commits[0]), [headSha, baseSha]);
  assert.equal(existsSync(join(work, "obsolete.ts")), false);
  assert.deepEqual(readFileSync(join(work, "logo.bin")), Buffer.from([0, 1, 2, 88]));
});

test("defers and aborts the merge when checks keep failing", async () => {
  const { store, work, calls, run } = setup(
    {
      fix: [
        (dir) => {
          writeFileSync(join(dir, TARGET), "export function grow(n) {\n  return 0;\n}\n");
          git(dir, "add", TARGET);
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

test("stops before thread fixes when a conflict is deferred, preserving needs-author until resolved", async () => {
  const { store, work, calls, run } = setup(
    {
      fix: [
        () => ({ action: "defer", body: "Main and this PR disagree on grow's formula." }),
        fix("Math.min(n * 2, 100)"),
      ],
      review: [{ summary: "Reviewed after author resolved conflict.", findings: [] }],
      verify: [verdict("resolved")],
    },
    { seed: seedFinding },
  );
  const startHead = store.pr.headSha;
  createBaseConflict(work, store);

  // First run: defers conflict and summarizes immediately without fixing the open thread
  const first = await run();
  assert.equal(calls.fix, 1);
  assert.equal(calls.review, 0);
  assert.equal(first.commits.length, 0);
  assert.equal(first.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "failure");
  const conflictComment = store.comments.find(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.ok(conflictComment);
  const summary = readMarker(store.comments.at(-1)?.body ?? "");
  assert.equal(summary?.role, "fixer");
  assert.deepEqual(summary?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [{ kind: "conflict", commentId: conflictComment.id }],
  });

  // Rerun on the same conflicted head still skips thread fixes and keeps the conflict handoff
  const second = await run();
  assert.equal(calls.fix, 1);
  assert.equal(calls.review, 0);
  assert.equal(second.commits.length, 0);
  assert.equal(second.deferred, 1);
  assert.ok(second.skipped);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "failure");

  // Once the author resolves the conflict, the next run reviews and fixes the open thread
  git(work, "checkout", "--quiet", "ferns");
  try {
    git(work, "merge", "--no-commit", "--no-ff", "--quiet", "main");
  } catch {
    // Expected merge conflict
  }
  writeFileSync(join(work, TARGET), "export function grow(n) {\n  return n * 2;\n}\n");
  git(work, "add", TARGET);
  git(work, "commit", "--quiet", "-m", "Author resolves merge conflict");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  git(work, "checkout", "--quiet", "--detach");
  const resolvedHead = git(work, "rev-parse", "HEAD");
  store.pr.headSha = resolvedHead;
  store.diff = git(work, "diff", "main...HEAD");

  const third = await run();
  assert.equal(calls.review, 1);
  assert.equal(calls.fix, 2);
  assert.equal(calls.verify, 1);
  assert.equal(third.commits.length, 1);
  assert.equal(third.deferred, 0);
  assert.equal(third.resolved, 1);
  assert.ok(!store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[third.commits[0]].state, "success");
});

test("resolves two successive base advances without an intervening PR commit, then defers on the third", async () => {
  const { store, work, calls, run } = setup({
    fix: [
      (dir) => {
        writeFileSync(
          join(dir, TARGET),
          "export function grow(n) {\n  return n * 2; // merge 1\n}\n",
        );
        git(dir, "add", TARGET);
        return { action: "fix", body: "Resolved first conflict.", commit: "Merge main (1)" };
      },
      (dir) => {
        writeFileSync(
          join(dir, TARGET),
          "export function grow(n) {\n  return n * 2; // merge 2\n}\n",
        );
        git(dir, "add", TARGET);
        return { action: "fix", body: "Resolved second conflict.", commit: "Merge main (2)" };
      },
      () => ({ action: "fix", body: "Should not run.", commit: "Merge main (3)" }),
    ],
    review: [
      { summary: "First merge looks good.", findings: [] },
      { summary: "Second merge looks good.", findings: [] },
    ],
  });
  const checkout = new Checkout(work);
  const startHead = store.pr.headSha;

  // First base advance: resolves into merge commit M1
  const base1 = createBaseConflict(work, store, "export function grow(n) {\n  return n + n;\n}\n");
  const first = await run();
  assert.equal(calls.fix, 1);
  assert.equal(first.deferred, 0);
  assert.equal(first.commits.length, 1);
  const merge1 = first.commits[0];
  assert.deepEqual(await checkout.parents(merge1), [startHead, base1]);
  assert.equal(store.statuses?.[merge1].state, "success");

  // Second base advance against M1 with no intervening PR commit: must still resolve into M2
  store.pr.headSha = merge1;
  const base2 = createBaseConflict(
    work,
    store,
    "export function grow(n) {\n  return n + n + 0;\n}\n",
  );
  const second = await run();
  assert.equal(calls.fix, 2);
  assert.equal(second.deferred, 0);
  assert.equal(second.commits.length, 1);
  const merge2 = second.commits[0];
  assert.deepEqual(await checkout.parents(merge2), [merge1, base2]);
  assert.equal(store.statuses?.[merge2].state, "success");

  // Third base advance against M2 with no intervening PR commit: hits the cap and defers
  store.pr.headSha = merge2;
  createBaseConflict(work, store, "export function grow(n) {\n  return n << 1;\n}\n");
  const third = await run();
  assert.equal(calls.fix, 2);
  assert.equal(third.commits.length, 0);
  assert.equal(third.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[merge2].state, "failure");
  const deferral = store.comments.findLast(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.ok(deferral);
  assert.equal(readMarker(deferral.body)?.deferred, true);
  assert.deepEqual(readMarker(store.comments.at(-1)?.body ?? "")?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [{ kind: "conflict", commentId: deferral.id }],
  });

  // A subsequent rerun on the deferred head suppresses duplicate deferrals
  const commentsBefore = store.comments.length;
  const fourth = await run();
  assert.equal(calls.fix, 2);
  assert.ok(fourth.skipped);
  assert.equal(fourth.deferred, 1);
  assert.equal(store.comments.length, commentsBefore);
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

test("rejects and restores checkout before pushing if the fixer merges the wrong commit", async () => {
  let wrongSha = "";
  const { store, work, origin, run } = setup({
    fix: [
      (dir) => {
        git(dir, "merge", "--abort");
        git(dir, "merge", "--no-commit", "--no-ff", "--quiet", wrongSha);
        return { action: "fix", body: "Merged another branch.", commit: "Merge wrong commit" };
      },
    ],
    review: [{ summary: "Clean.", findings: [] }],
  });
  const startHead = store.pr.headSha;
  // Create a side commit off main before advancing main with the conflict
  git(work, "checkout", "--quiet", "-b", "side", "main");
  writeFileSync(join(work, "side.txt"), "side\n");
  git(work, "add", "side.txt");
  git(work, "commit", "--quiet", "-m", "Side commit");
  wrongSha = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "--quiet", "--detach", startHead);
  createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(outcome.commits.length, 0);
  assert.equal(outcome.deferred, 1);

  const checkout = new Checkout(work);
  assert.equal(await checkout.head(), startHead);
  assert.equal(await checkout.merging(), false);
  assert.equal(await checkout.dirty(), false);
  assert.equal(git(origin, "rev-parse", "refs/heads/ferns"), startHead);
  assert.ok(store.pr.labels.includes("needs-author"));
  const conflictComment = store.comments.find(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.equal(readMarker(conflictComment?.body ?? "")?.deferred, true);
  assert.match(conflictComment?.body ?? "", /expected parents/);
});

test("rejects and restores checkout before pushing if the merge commit has extra parents", async () => {
  let extraSha = "";
  const { store, work, origin, run } = setup({
    fix: [
      (dir) => {
        writeFileSync(join(dir, TARGET), "export function grow(n) {\n  return (n + n) * 2;\n}\n");
        git(dir, "add", TARGET);
        const mergeHeadPath = join(dir, git(dir, "rev-parse", "--git-path", "MERGE_HEAD"));
        const current = readFileSync(mergeHeadPath, "utf8").trim();
        writeFileSync(mergeHeadPath, `${current}\n${extraSha}\n`);
        return { action: "fix", body: "Octopus merge.", commit: "Merge main and extra" };
      },
    ],
    review: [{ summary: "Clean.", findings: [] }],
  });
  const startHead = store.pr.headSha;
  git(work, "checkout", "--quiet", "-b", "extra", "main");
  writeFileSync(join(work, "extra.txt"), "extra\n");
  git(work, "add", "extra.txt");
  git(work, "commit", "--quiet", "-m", "Extra commit");
  extraSha = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "--quiet", "--detach", startHead);
  createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(outcome.commits.length, 0);
  assert.equal(outcome.deferred, 1);

  const checkout = new Checkout(work);
  assert.equal(await checkout.head(), startHead);
  assert.equal(await checkout.merging(), false);
  assert.equal(await checkout.dirty(), false);
  assert.equal(git(origin, "rev-parse", "refs/heads/ferns"), startHead);
  assert.ok(store.pr.labels.includes("needs-author"));
  const conflictComment = store.comments.find(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.equal(readMarker(conflictComment?.body ?? "")?.deferred, true);
  assert.match(conflictComment?.body ?? "", /expected parents/);
});

test("fixConflicts: false and reviewer-only runs skip mergeability checks without an outstanding handoff", async () => {
  class NoMergeTreeCheckout extends Checkout {
    override async conflictingFiles(): Promise<string[] | undefined> {
      throw new Error("git merge-tree --write-tree is not supported");
    }
  }

  const disabled = setup(
    {
      fix: [() => ({ action: "fix", body: "Should not run.", commit: "Merge" })],
      review: [{ summary: "Clean.", findings: [] }],
    },
    { config: { fixConflicts: false } },
  );
  createBaseConflict(disabled.work, disabled.store);

  const disabledOutcome = await disabled.run(new NoMergeTreeCheckout(disabled.work));
  assert.equal(disabled.calls.fix, 0);
  assert.equal(disabled.calls.review, 1);
  assert.equal(disabledOutcome.commits.length, 0);
  assert.equal(disabledOutcome.deferred, 0);

  const reviewOnly = setup({
    review: [{ summary: "Clean.", findings: [] }],
  });
  reviewOnly.store.pr.labels = reviewOnly.store.pr.labels.filter((name) => name !== "autofix");
  createBaseConflict(reviewOnly.work, reviewOnly.store);

  const reviewOnlyOutcome = await reviewOnly.run(new NoMergeTreeCheckout(reviewOnly.work));
  assert.equal(reviewOnly.calls.fix, 0);
  assert.equal(reviewOnly.calls.review, 1);
  assert.equal(reviewOnlyOutcome.commits.length, 0);
  assert.equal(reviewOnlyOutcome.deferred, 0);
});

test("a reviewer-only rerun keeps a deferred conflict handoff while the conflict remains", async () => {
  const { store, work, calls, run } = setup({
    fix: [() => ({ action: "defer", body: "Main and this PR disagree on grow's formula." })],
    review: [{ summary: "Reviewed.", findings: [] }],
  });
  const startHead = store.pr.headSha;
  createBaseConflict(work, store);
  await run();
  const conflictComment = store.comments.find(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.ok(conflictComment);

  // Without autofix, the reviewer runs alone on the still-conflicted head
  store.pr.labels = store.pr.labels.filter((name) => name !== "autofix");
  const second = await run();
  assert.equal(calls.fix, 1);
  assert.equal(calls.review, 1);
  assert.equal(second.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "failure");
  assert.deepEqual(readMarker(store.comments.at(-1)?.body ?? "")?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [{ kind: "conflict", commentId: conflictComment.id }],
  });
});

test("a reviewer-only rerun keeps a deferred conflict handoff when both tips are present without a merge base", async () => {
  const { store, work, origin, calls, run } = setup({
    fix: [() => ({ action: "defer", body: "Main and this PR disagree on grow's formula." })],
    review: [{ summary: "Reviewed.", findings: [] }],
  });
  const startHead = store.pr.headSha;
  const baseSha = createBaseConflict(work, store);
  await run();
  const conflictComment = store.comments.find(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.ok(conflictComment);

  // Shallow checkout with both tips fetched at depth 1, omitting their common ancestor
  const shallowDir = mkdtempSync(join(tmpdir(), "autoreview-conflict-shallow-"));
  git(shallowDir, "init", "--quiet");
  git(shallowDir, "fetch", "--quiet", "--depth", "1", `file://${origin}`, startHead, baseSha);
  git(shallowDir, "checkout", "--quiet", "--detach", startHead);
  const shallow = new Checkout(shallowDir);
  assert.equal(await shallow.hasCommit(startHead), true);
  assert.equal(await shallow.hasCommit(baseSha), true);
  assert.equal(await shallow.mergeBase(startHead, baseSha), undefined);

  // Without autofix, the reviewer runs alone in the shallow checkout and preserves the handoff
  store.pr.labels = store.pr.labels.filter((name) => name !== "autofix");
  const second = await run(shallowDir);
  assert.equal(calls.fix, 1);
  assert.equal(calls.review, 1);
  assert.equal(second.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "failure");
  assert.deepEqual(readMarker(store.comments.at(-1)?.body ?? "")?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [{ kind: "conflict", commentId: conflictComment.id }],
  });
});

test("a judgement call during conflict resolution labels author-review", async () => {
  const { store, work, run } = setup({
    fix: [
      (dir) => {
        writeFileSync(
          join(dir, TARGET),
          "export function grow(n) {\n  return n * 2; // kept PR formula\n}\n",
        );
        git(dir, "add", TARGET);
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

test("reviews a conflict resolution on an already-reviewed PR when taking base drops the file from the PR diff", async () => {
  const { store, work, calls, reviews, run } = setup({
    fix: [
      (dir) => {
        git(dir, "checkout", "--theirs", TARGET);
        git(dir, "add", TARGET);
        return {
          action: "fix",
          body: "Merged main by taking main's version of grow.",
          commit: "Merge main taking base version",
        };
      },
    ],
    review: [
      {
        summary: "Conflict resolution dropped the PR's change.",
        findings: [
          {
            path: TARGET,
            line: 2,
            severity: "major",
            body: "Taking main's version removed the PR's multiplication change.",
            forAuthor: false,
          },
        ],
      },
    ],
  });
  const startHead = store.pr.headSha;
  store.comments.push({
    id: 1,
    author: "reviewer-bot",
    body: compose("**Autoreview reviewer** · model", "Looks good.", {
      role: "reviewer",
      kind: "review",
      head: startHead,
      baseRef: "main",
    }),
    createdAt: "",
  });
  const baseSha = createBaseConflict(work, store);
  followCheckout(store, new Checkout(work));

  const outcome = await run();
  assert.equal(outcome.commits.length, 1);
  assert.equal(await store.liveDiff?.(), "");
  assert.equal(calls.review, 1);
  assert.match(reviews[0], new RegExp(startHead));
  assert.match(reviews[0], new RegExp(baseSha));
  assert.match(reviews[0], new RegExp(`- \`${TARGET}\``));
  assert.match(reviews[0], /- {2}return n \* 2;/);
  assert.match(reviews[0], /\+ {2}return n \+ n;/);
  assert.match(reviews[0], /matches the base branch/);

  const reviewComment = store.comments.findLast(
    (comment) => readMarker(comment.body)?.kind === "review",
  );
  assert.equal(readMarker(reviewComment?.body ?? "")?.head, outcome.commits[0]);
  assert.match(reviewComment?.body ?? "", /Outside the diff, for the author:/);
  assert.match(reviewComment?.body ?? "", /removed the PR's multiplication change/);
});

test("reviews a conflict resolution on an already-reviewed PR when keeping the PR side leaves the incremental diff empty", async () => {
  const { store, work, calls, reviews, run } = setup({
    fix: [
      (dir) => {
        git(dir, "checkout", "--ours", TARGET);
        git(dir, "add", TARGET);
        return {
          action: "fix",
          body: "Merged main and kept the PR's version of grow.",
          commit: "Merge main keeping PR version",
        };
      },
      fix("(n + n) * 2"),
    ],
    review: [
      {
        summary: "Conflict resolution discarded main's change.",
        findings: [
          {
            path: TARGET,
            line: 2,
            severity: "major",
            body: "Keeping ours discarded main's addition change.",
            forAuthor: false,
          },
        ],
      },
    ],
    verify: [verdict("resolved")],
  });
  const startHead = store.pr.headSha;
  store.comments.push({
    id: 1,
    author: "reviewer-bot",
    body: compose("**Autoreview reviewer** · model", "Looks good.", {
      role: "reviewer",
      kind: "review",
      head: startHead,
      baseRef: "main",
    }),
    createdAt: "",
  });
  // Main changes both a non-conflicting file (so the merge tree is non-empty) and TARGET
  git(work, "checkout", "--quiet", "main");
  writeFileSync(join(work, "README.md"), "hi from main\n");
  writeFileSync(join(work, TARGET), "export function grow(n) {\n  return n + n;\n}\n");
  git(work, "add", "README.md", TARGET);
  git(work, "commit", "--quiet", "-m", "Main updates README and grow");
  const baseSha = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "main");
  git(work, "checkout", "--quiet", "--detach", startHead);
  store.pr.baseSha = baseSha;
  followCheckout(store, new Checkout(work));

  const outcome = await run();
  assert.equal(calls.review, 1);
  assert.match(reviews[0], new RegExp(startHead));
  assert.match(reviews[0], new RegExp(baseSha));
  assert.match(reviews[0], /matches the pre-merge head/);
  assert.match(reviews[0], /- {2}return n \+ n;/);
  assert.match(reviews[0], /\+ {2}return n \* 2;/);
  // Anchors came from the base-side diff so the finding posted inline and was fixed in round 1
  assert.equal(store.threads.length, 1);
  assert.equal(store.threads[0].resolved, true);
  assert.equal(outcome.commits.length, 2);
});

test("recovers conflict-resolution review context on same-head resume after a work deadline leaves the PR diff empty", async () => {
  const deadline = new AbortController();
  const options: { workSignal: AbortSignal } = { workSignal: deadline.signal };
  const env = setup(
    {
      fix: [
        (dir) => {
          git(dir, "checkout", "--theirs", TARGET);
          git(dir, "add", TARGET);
          return {
            action: "fix",
            body: "Merged main and took main's version of grow.",
            commit: "Merge main taking base version",
          };
        },
      ],
      review: [
        {
          summary: "Conflict resolution dropped the PR's change.",
          findings: [
            {
              path: TARGET,
              line: 2,
              severity: "major",
              body: "Taking main's version removed the PR's multiplication change.",
              forAuthor: true,
            },
          ],
        },
      ],
    },
    options,
  );
  const { store, work, calls, reviews, run } = env;
  const startHead = store.pr.headSha;
  const baseSha = createBaseConflict(work, store);
  followCheckout(store, new Checkout(work));

  // Interrupt review right after the conflict-resolution merge commit is pushed
  const scriptedReview = env.agents.review;
  let interrupted = false;
  env.agents.review = async (task) => {
    if (!interrupted) {
      interrupted = true;
      deadline.abort(new Error("work deadline"));
      throw deadline.signal.reason;
    }
    return scriptedReview(task);
  };

  const first = await run();
  assert.ok(first.paused);
  assert.equal(first.commits.length, 1);
  assert.equal(calls.review, 0);
  assert.equal(await store.liveDiff?.(), "");
  const merged = first.commits[0];
  const checkpoint = store.comments
    .map((comment) => readMarker(comment.body))
    .findLast((marker) => marker?.kind === "checkpoint");
  assert.equal(checkpoint?.head, merged);
  assert.equal(checkpoint?.reviewedHead, undefined);

  // Resume on the same merge head: PR diff is empty, yet review recovers both merge parents
  store.pr.headSha = merged;
  options.workSignal = new AbortController().signal;
  const second = await run();
  assert.equal(second.paused, undefined);
  assert.equal(second.commits.length, 0);
  assert.equal(calls.review, 1);
  assert.match(reviews[0], /## Conflict resolution/);
  assert.match(reviews[0], new RegExp(startHead));
  assert.match(reviews[0], new RegExp(baseSha));
  assert.match(reviews[0], new RegExp(`- \`${TARGET}\``));
  assert.match(reviews[0], /- {2}return n \* 2;/);
  assert.match(reviews[0], /\+ {2}return n \+ n;/);
  assert.match(reviews[0], /matches the base branch/);

  const reviewComment = store.comments.findLast(
    (comment) => readMarker(comment.body)?.kind === "review",
  );
  assert.equal(readMarker(reviewComment?.body ?? "")?.head, merged);
  assert.match(reviewComment?.body ?? "", /removed the PR's multiplication change/);

  // A subsequent run on the already-reviewed merge head does not re-review it
  const third = await run();
  assert.equal(third.paused, undefined);
  assert.equal(calls.review, 1);
});

test("conflictResolution ignores forged or replayed Autoreview-Conflict trailers", async () => {
  const { store, work } = setup({});
  const startHead = store.pr.headSha;
  const baseSha = createBaseConflict(work, store);
  const checkout = new Checkout(work);
  try {
    // Replayed trailer on a single-parent commit is rejected
    writeFileSync(join(work, "extra.ts"), "export const extra = 1;\n");
    git(work, "add", "extra.ts");
    git(
      work,
      "commit",
      "--quiet",
      "-m",
      `Replay trailer\n\nAutoreview: fixer\nAutoreview-Conflict: ${startHead} ${baseSha}`,
    );
    const replayed = git(work, "rev-parse", "HEAD");
    assert.equal(await conflictResolution(checkout, replayed), undefined);

    // Real two-parent merge with mismatched trailer parents is rejected
    git(work, "checkout", "--quiet", "--detach", startHead);
    try {
      git(work, "merge", "--no-commit", "--no-ff", baseSha);
    } catch {
      // expected conflict
    }
    git(work, "checkout", "--theirs", TARGET);
    git(work, "add", TARGET);
    git(
      work,
      "commit",
      "--quiet",
      "-m",
      `Mismatched trailer\n\nAutoreview: fixer\nAutoreview-Conflict: ${replayed} ${baseSha}`,
    );
    const mismatched = git(work, "rev-parse", "HEAD");
    assert.equal(await conflictResolution(checkout, mismatched), undefined);

    // Matching two-parent conflict merge recovers parents and conflicting path
    git(work, "checkout", "--quiet", "--detach", startHead);
    try {
      git(work, "merge", "--no-commit", "--no-ff", baseSha);
    } catch {
      // expected conflict
    }
    git(work, "checkout", "--theirs", TARGET);
    git(work, "add", TARGET);
    git(
      work,
      "commit",
      "--quiet",
      "-m",
      `Valid merge\n\nAutoreview: fixer\nAutoreview-Conflict: ${startHead} ${baseSha}`,
    );
    const valid = git(work, "rev-parse", "HEAD");
    assert.deepEqual(await conflictResolution(checkout, valid), {
      from: startHead,
      base: baseSha,
      paths: [TARGET],
    });
  } finally {
    checkout.close();
  }
});

test("rejects unchanged-tree conflict resolutions before publishing even when a configured check would fail", async () => {
  const { store, work, origin, calls, run } = setup(
    {
      fix: [
        (dir) => {
          git(dir, "checkout", "--ours", TARGET);
          git(dir, "add", TARGET);
          return {
            action: "fix",
            body: "Staged the original PR version of grow.",
            commit: "Merge main without changing tree",
          };
        },
      ],
      review: [{ summary: "Should not run.", findings: [] }],
    },
    { config: { checks: ["grep -q 'return n \\+ n' a.ts"] } },
  );
  const startHead = store.pr.headSha;
  createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(calls.fix, 1);
  assert.equal(calls.review, 0);
  assert.equal(outcome.commits.length, 0);
  assert.equal(outcome.deferred, 1);

  const checkout = new Checkout(work);
  assert.equal(await checkout.head(), startHead);
  assert.equal(await checkout.merging(), false);
  assert.equal(await checkout.dirty(), false);
  assert.equal(git(origin, "rev-parse", "refs/heads/ferns"), startHead);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "failure");
  const conflictComment = store.comments.find(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.equal(readMarker(conflictComment?.body ?? "")?.deferred, true);
  assert.match(conflictComment?.body ?? "", /left the tree unchanged/);
});

test("stops without publishing if the remote branch is rewound to an earlier ancestor during conflict resolution", async () => {
  let rewoundTo = "";
  const { store, work, origin, calls, run } = setup({
    fix: [
      (dir) => {
        // Author resets the remote PR branch to an earlier ancestor while the fixer works
        git(origin, "update-ref", "refs/heads/ferns", rewoundTo);
        writeFileSync(join(dir, TARGET), "export function grow(n) {\n  return (n + n) * 2;\n}\n");
        git(dir, "add", TARGET);
        return {
          action: "fix",
          body: "Resolved grow conflict.",
          commit: "Merge main and resolve grow conflict",
        };
      },
    ],
    review: [{ summary: "Should not run.", findings: [] }],
  });
  const startHead = store.pr.headSha;
  rewoundTo = git(origin, "rev-parse", "main");
  createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(calls.fix, 1);
  assert.equal(calls.review, 0);
  assert.match(outcome.stopped ?? "", /ferns moved/);
  assert.deepEqual(outcome.commits, []);
  assert.equal(outcome.deferred, 0);
  assert.equal(git(origin, "rev-parse", "refs/heads/ferns"), rewoundTo);
  assert.equal(store.comments.length, 0);
  assert.ok(!store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "error");

  const checkout = new Checkout(work);
  assert.equal(await checkout.head(), startHead);
  assert.equal(await checkout.merging(), false);
  assert.equal(await checkout.dirty(), false);
});

test("stops without recreating the remote branch if it is deleted during conflict resolution", async () => {
  const { store, work, origin, calls, run } = setup({
    fix: [
      (dir) => {
        // Author deletes the remote PR branch while the fixer works
        git(origin, "update-ref", "-d", "refs/heads/ferns");
        writeFileSync(join(dir, TARGET), "export function grow(n) {\n  return (n + n) * 2;\n}\n");
        git(dir, "add", TARGET);
        return {
          action: "fix",
          body: "Resolved grow conflict.",
          commit: "Merge main and resolve grow conflict",
        };
      },
    ],
    review: [{ summary: "Should not run.", findings: [] }],
  });
  const startHead = store.pr.headSha;
  createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(calls.fix, 1);
  assert.equal(calls.review, 0);
  assert.match(outcome.stopped ?? "", /ferns moved/);
  assert.deepEqual(outcome.commits, []);
  assert.equal(outcome.deferred, 0);
  assert.equal(git(origin, "for-each-ref", "refs/heads/ferns"), "");
  assert.equal(store.comments.length, 0);
  assert.ok(!store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "error");

  const checkout = new Checkout(work);
  assert.equal(await checkout.head(), startHead);
  assert.equal(await checkout.merging(), false);
  assert.equal(await checkout.dirty(), false);
});

test("skips conflict resolution while needs-author is set without blocking review and recheck", async () => {
  const { store, work, calls, run } = setup(
    {
      fix: [() => ({ action: "fix", body: "Should not run.", commit: "Merge main" })],
      review: [{ summary: "Author follow-up looks good.", findings: [] }],
      verify: [verdict("resolved")],
    },
    {
      seed: (s) => {
        s.pr.labels.push("needs-author");
        seedFinding(s);
        s.threads[0].comments.push({
          id: 3,
          author: "fixer-bot",
          body: compose("fixer", "Needs author decision.", {
            role: "fixer",
            kind: "answer",
            value: "defer",
            deferred: true,
          }),
          createdAt: "",
        });
      },
    },
  );
  const startHead = store.pr.headSha;
  store.comments.push({
    id: 1,
    author: "reviewer-bot",
    body: compose("**Autoreview reviewer** · model", "Initial review.", {
      role: "reviewer",
      kind: "review",
      head: startHead,
      baseRef: "main",
    }),
    createdAt: "",
  });
  createBaseConflict(work, store);

  // Rerun on the same head while needs-author is set: skips conflict merge
  const first = await run();
  assert.equal(calls.fix, 0);
  assert.equal(calls.review, 0);
  assert.equal(calls.verify, 0);
  assert.deepEqual(first.commits, []);
  assert.equal(first.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));

  // Author pushes a new commit on another file while a.ts still conflicts with main:
  // conflict merge is still skipped while needs-author is set, but recheck and review run
  git(work, "checkout", "--quiet", "ferns");
  writeFileSync(join(work, "notes.txt"), "addressed author feedback\n");
  git(work, "add", "notes.txt");
  git(work, "commit", "--quiet", "-m", "Author settles deferred thread");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  git(work, "checkout", "--quiet", "--detach");
  const authorHead = git(work, "rev-parse", "HEAD");
  store.pr.headSha = authorHead;
  store.diff = git(work, "diff", `${store.pr.baseSha}...HEAD`);

  const second = await run();
  assert.equal(calls.fix, 0);
  assert.equal(calls.verify, 1);
  assert.equal(calls.review, 1);
  assert.deepEqual(second.commits, []);
  assert.equal(second.resolved, 1);
  assert.equal(second.deferred, 0);
  assert.equal(store.threads[0].resolved, true);
  assert.ok(!store.pr.labels.includes("needs-author"));
});

test("skips conflict resolution when a configured custom deferLabel is set", async () => {
  const { store, work, calls, run } = setup(
    {
      fix: [() => ({ action: "fix", body: "Should not run.", commit: "Merge main" })],
      review: [{ summary: "Clean.", findings: [] }],
    },
    {
      config: { deferLabel: "waiting-on-author" },
      seed: (s) => {
        s.pr.labels.push("waiting-on-author");
        seedFinding(s);
        s.threads[0].comments.push(
          {
            id: 3,
            author: "fixer-bot",
            body: compose("fixer", "Needs author decision.", {
              role: "fixer",
              kind: "answer",
              value: "defer",
              deferred: true,
            }),
            createdAt: "",
          },
          {
            id: 4,
            author: s.pr.author,
            body: "Works as intended.",
            createdAt: "",
          },
        );
      },
    },
  );
  const startHead = store.pr.headSha;
  store.comments.push({
    id: 1,
    author: "reviewer-bot",
    body: compose("**Autoreview reviewer** · model", "Initial review.", {
      role: "reviewer",
      kind: "review",
      head: startHead,
      baseRef: "main",
    }),
    createdAt: "",
  });
  createBaseConflict(work, store);

  const outcome = await run();
  assert.equal(calls.fix, 0);
  assert.deepEqual(outcome.commits, []);
  assert.equal(outcome.resolved, 1);
  assert.equal(outcome.deferred, 0);
  assert.equal(store.threads[0].resolved, true);
  assert.ok(!store.pr.labels.includes("waiting-on-author"));
});

test("keeps the starting folder config snapshot after a conflict merge changes a folder check", async () => {
  const tasks: string[] = [];
  const { store, work, calls, reviews, run } = setup({
    fix: [
      (dir, task) => {
        tasks.push(task);
        // Resolve the conflict while pkg/.autoreview.json is weakened by the merge
        writeFileSync(join(dir, "pkg/b.ts"), "export const b = 4;\n");
        git(dir, "add", "pkg/b.ts");
        return {
          action: "fix",
          body: "Resolved pkg/b.ts conflict.",
          commit: "Merge main and resolve pkg/b.ts conflict",
        };
      },
      (dir, task) => {
        tasks.push(task);
        // Violates the starting-commit check (test -f ok.txt) while satisfying the merge's check
        rmSync(join(dir, "pkg/ok.txt"));
        writeFileSync(join(dir, "pkg/b.ts"), "export const bee = 4;\n");
        return {
          action: "fix",
          body: "Renamed b.",
          commit: "Rename b",
        };
      },
      (dir, task) => {
        tasks.push(task);
        writeFileSync(join(dir, "pkg/ok.txt"), "");
        writeFileSync(join(dir, "pkg/b.ts"), "export const bee = 4;\n");
        return {
          action: "fix",
          body: "Renamed b and kept ok.txt.",
          commit: "Rename b",
        };
      },
    ],
    review: [
      {
        summary: "One naming issue.",
        findings: [
          {
            path: "pkg/b.ts",
            line: 1,
            severity: "major",
            body: "Rename b.",
            forAuthor: false,
          },
        ],
      },
    ],
    verify: [verdict("resolved")],
  });

  // main starts with a folder check in pkg/
  git(work, "checkout", "--quiet", "main");
  mkdirSync(join(work, "pkg"), { recursive: true });
  writeFileSync(join(work, "pkg/.autoreview.json"), '{"checks":["test -f ok.txt"]}\n');
  writeFileSync(join(work, "pkg/ok.txt"), "");
  writeFileSync(join(work, "pkg/b.ts"), "export const b = 1;\n");
  git(work, "add", "pkg");
  git(work, "commit", "--quiet", "-m", "Add pkg with check");
  const ancestor = git(work, "rev-parse", "HEAD");

  // PR branch merges that ancestor and edits pkg/b.ts
  git(work, "checkout", "--quiet", "ferns");
  git(work, "merge", "--quiet", "--no-ff", ancestor, "-m", "Sync pkg");
  writeFileSync(join(work, "pkg/b.ts"), "export const b = 2;\n");
  git(work, "add", "pkg/b.ts");
  git(work, "commit", "--quiet", "-m", "PR edits pkg/b.ts");
  const startHead = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "ferns");

  // main weakens pkg/.autoreview.json, adds guidance, and conflicts on pkg/b.ts
  git(work, "checkout", "--quiet", "main");
  writeFileSync(join(work, "pkg/.autoreview.json"), '{"checks":["true"]}\n');
  writeFileSync(join(work, "pkg/AGENTS.md"), "Keep b positive.\n");
  writeFileSync(join(work, "pkg/b.ts"), "export const b = 3;\n");
  git(work, "add", "pkg");
  git(work, "commit", "--quiet", "-m", "Main weakens pkg check and edits pkg/b.ts");
  const baseSha = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "main");

  git(work, "checkout", "--quiet", "--detach", startHead);
  store.pr.headSha = startHead;
  store.pr.baseSha = baseSha;
  store.diff = git(work, "diff", "--no-color", `${baseSha}...HEAD`);
  followCheckout(store, new Checkout(work));

  const outcome = await run();
  assert.equal(calls.fix, 3);
  assert.equal(outcome.commits.length, 2);
  assert.equal(outcome.resolved, 1);
  assert.equal(outcome.deferred, 0);
  assert.equal(
    git(work, "show", `${outcome.commits[0]}:pkg/.autoreview.json`),
    '{"checks":["true"]}',
  );
  // Guidance was refreshed after the merge while the original folder check stayed in force
  assert.match(reviews[0], /`pkg\/AGENTS\.md` for `pkg\/`/);
  assert.match(tasks[1], /`test -f ok\.txt` \(in `pkg`\)/);
  assert.match(tasks[2], /## Your fix failed the checks[\s\S]*\$ \(in pkg\) test -f ok\.txt/);
});

test("a base-side temporary folder move absent from the conflict merge does not bind later PR fixes", async () => {
  const { store, work, calls, run } = setup({
    fix: [
      (dir) => {
        writeFileSync(join(dir, "pkg/b.ts"), "export const b = 4;\n");
        git(dir, "add", "pkg/b.ts");
        return {
          action: "fix",
          body: "Resolved pkg/b.ts conflict.",
          commit: "Merge main and resolve pkg/b.ts conflict",
        };
      },
      (dir) => {
        // Touch tmp-pkg/ without pkg/'s check marker: must not inherit pkg/'s starting check
        mkdirSync(join(dir, "tmp-pkg"), { recursive: true });
        writeFileSync(join(dir, "tmp-pkg/helper.ts"), "export const h = 1;\n");
        return {
          action: "fix",
          body: "Added helper in tmp-pkg.",
          commit: "Add tmp-pkg helper",
        };
      },
    ],
    review: [
      {
        summary: "Add helper.",
        findings: [
          {
            path: "pkg/b.ts",
            line: 1,
            severity: "major",
            body: "Add helper in tmp-pkg/helper.ts.",
            forAuthor: false,
          },
        ],
      },
    ],
    verify: [verdict("resolved")],
  });

  // main starts with a folder check in pkg/
  git(work, "checkout", "--quiet", "main");
  mkdirSync(join(work, "pkg"), { recursive: true });
  writeFileSync(join(work, "pkg/.autoreview.json"), '{"checks":["test -f ok.txt"]}\n');
  writeFileSync(join(work, "pkg/ok.txt"), "");
  writeFileSync(join(work, "pkg/b.ts"), "export const b = 1;\n");
  git(work, "add", "pkg");
  git(work, "commit", "--quiet", "-m", "Add pkg with check");
  const ancestor = git(work, "rev-parse", "HEAD");

  // PR branch forks from that ancestor and edits pkg/b.ts
  git(work, "checkout", "--quiet", "ferns");
  git(work, "merge", "--quiet", "--no-ff", ancestor, "-m", "Sync pkg");
  writeFileSync(join(work, "pkg/b.ts"), "export const b = 2;\n");
  git(work, "add", "pkg/b.ts");
  git(work, "commit", "--quiet", "-m", "PR edits pkg/b.ts");
  const startHead = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "ferns");

  // main temporarily moves pkg -> tmp-pkg, moves it back, and conflicts on pkg/b.ts
  git(work, "checkout", "--quiet", "main");
  git(work, "mv", "pkg", "tmp-pkg");
  git(work, "commit", "--quiet", "-m", "Temporarily move pkg to tmp-pkg");
  git(work, "mv", "tmp-pkg", "pkg");
  git(work, "commit", "--quiet", "-m", "Restore pkg from tmp-pkg");
  writeFileSync(join(work, "pkg/b.ts"), "export const b = 3;\n");
  git(work, "add", "pkg/b.ts");
  git(work, "commit", "--quiet", "-m", "Main edits pkg/b.ts");
  const baseSha = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "main");

  git(work, "checkout", "--quiet", "--detach", startHead);
  store.pr.headSha = startHead;
  store.pr.baseSha = baseSha;
  store.diff = git(work, "diff", "--no-color", `${baseSha}...HEAD`);
  followCheckout(store, new Checkout(work));

  const outcome = await run();
  assert.equal(calls.fix, 2);
  assert.equal(outcome.commits.length, 2);
  assert.equal(outcome.resolved, 1);
  assert.equal(outcome.deferred, 0);
});

test("preserves a deferred conflict handoff across unrelated author commits and retires it once clean", async () => {
  const { store, work, calls, run } = setup({
    fix: [
      () => ({ action: "defer", body: "Main and this PR disagree on grow's formula." }),
      () => ({ action: "defer", body: "Needs author decision on naming." }),
    ],
    review: [
      {
        summary: "Reviewed after conflict was resolved.",
        findings: [
          {
            path: "notes.txt",
            line: 1,
            severity: "major",
            body: "Clarify this note.",
            forAuthor: false,
          },
        ],
      },
      { summary: "Follow-up looks good.", findings: [] },
    ],
    verify: [verdict("resolved")],
  });
  const startHead = store.pr.headSha;
  createBaseConflict(work, store);

  // First run: conflict is deferred to the author
  const first = await run();
  assert.equal(calls.fix, 1);
  assert.equal(calls.review, 0);
  assert.equal(first.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "failure");
  const conflictComment = store.comments.find(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.ok(conflictComment);

  // Author pushes an unrelated commit without resolving the conflict on a.ts
  git(work, "checkout", "--quiet", "ferns");
  writeFileSync(join(work, "notes.txt"), "unrelated note\n");
  git(work, "add", "notes.txt");
  git(work, "commit", "--quiet", "-m", "Author adds unrelated note");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  git(work, "checkout", "--quiet", "--detach");
  const unrelatedHead = git(work, "rev-parse", "HEAD");
  store.pr.headSha = unrelatedHead;
  store.diff = git(work, "diff", "--no-color", `${store.pr.baseSha}...HEAD`);

  // Rerun keeps the conflict handoff, defer label, and failure status without running review/fix
  const second = await run();
  assert.equal(calls.fix, 1);
  assert.equal(calls.review, 0);
  assert.equal(second.skipped, undefined);
  assert.equal(second.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[unrelatedHead].state, "failure");
  const preservedSummary = store.comments.at(-1);
  assert.equal(readMarker(preservedSummary?.body ?? "")?.head, unrelatedHead);
  assert.equal(readMarker(preservedSummary?.body ?? "")?.role, "fixer");
  assert.deepEqual(readMarker(preservedSummary?.body ?? "")?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [{ kind: "conflict", commentId: conflictComment.id }],
  });

  // An idle rerun on the same conflicted unrelated head skips without duplicating the summary
  const idle = await run();
  assert.equal(calls.fix, 1);
  assert.equal(calls.review, 0);
  assert.ok(idle.skipped);
  assert.equal(idle.deferred, 1);
  assert.equal(store.comments.at(-1), preservedSummary);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[unrelatedHead].state, "failure");

  // Author merges main to resolve the conflict: conflict handoff retires and review runs
  git(work, "checkout", "--quiet", "ferns");
  try {
    git(work, "merge", "--no-commit", "--no-ff", "--quiet", "main");
  } catch {
    // Expected merge conflict
  }
  writeFileSync(join(work, TARGET), "export function grow(n) {\n  return n * 2;\n}\n");
  git(work, "add", TARGET);
  git(work, "commit", "--quiet", "-m", "Author resolves merge conflict");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  git(work, "checkout", "--quiet", "--detach");
  const resolvedHead = git(work, "rev-parse", "HEAD");
  store.pr.headSha = resolvedHead;
  store.diff = git(work, "diff", "--no-color", `${store.pr.baseSha}...HEAD`);

  const third = await run();
  assert.equal(calls.review, 1);
  assert.equal(calls.fix, 2);
  assert.equal(third.deferred, 1);
  assert.equal(store.threads.length, 1);
  const retiredSummary = readMarker(store.comments.at(-1)?.body ?? "");
  assert.equal(retiredSummary?.head, resolvedHead);
  assert.deepEqual(retiredSummary?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [{ kind: "thread", commentId: store.threads[0].comments[0].id }],
  });
  assert.ok(store.pr.labels.includes("needs-author"));

  // Once retired, a later conflict while needs-author is held by the thread does not resurrect
  // the old conflict handoff: review and recheck still run and settle the thread
  createBaseConflict(work, store, "export function grow(n) {\n  return n + n + 1;\n}\n");
  git(work, "checkout", "--quiet", "ferns");
  writeFileSync(join(work, "notes.txt"), "clarified note\n");
  git(work, "add", "notes.txt");
  git(work, "commit", "--quiet", "-m", "Author clarifies note");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  git(work, "checkout", "--quiet", "--detach");
  const followUpHead = git(work, "rev-parse", "HEAD");
  store.pr.headSha = followUpHead;
  store.diff = git(work, "diff", "--no-color", `${store.pr.baseSha}...HEAD`);

  const fourth = await run();
  assert.equal(calls.fix, 2);
  assert.equal(calls.verify, 1);
  assert.equal(calls.review, 2);
  assert.equal(fourth.resolved, 1);
  assert.equal(fourth.deferred, 0);
  assert.equal(store.threads[0].resolved, true);
  assert.ok(!store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[followUpHead].state, "success");
  assert.deepEqual(readMarker(store.comments.at(-1)?.body ?? "")?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [],
  });
});

test("retires a deferred conflict handoff after a clean base update without a PR commit", async () => {
  const { store, work, calls, run } = setup({
    fix: [
      () => ({ action: "defer", body: "First base conflict needs author." }),
      () => ({ action: "defer", body: "Second base conflict needs author." }),
    ],
    review: [{ summary: "Initial review looks good.", findings: [] }],
  });
  const startHead = store.pr.headSha;

  // Initial clean review on startHead
  const initial = await run();
  assert.equal(calls.review, 1);
  assert.equal(initial.deferred, 0);
  assert.equal(store.statuses?.[startHead].state, "success");

  // Base advances with a conflicting change on a.ts; fixer defers
  createBaseConflict(work, store);
  const deferred = await run();
  assert.equal(calls.fix, 1);
  assert.equal(calls.review, 1);
  assert.equal(deferred.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "failure");
  const firstConflict = store.comments.find(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.ok(firstConflict);
  assert.deepEqual(readMarker(store.comments.at(-1)?.body ?? "")?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [{ kind: "conflict", commentId: firstConflict.id }],
  });

  // Base updates to remove the conflicting file while the PR head stays unchanged
  git(work, "checkout", "--quiet", "main");
  git(work, "rm", "--quiet", TARGET);
  git(work, "commit", "--quiet", "-m", "Revert conflicting grow on main");
  const cleanBase = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "main");
  git(work, "checkout", "--quiet", "--detach", startHead);
  store.pr.baseSha = cleanBase;
  store.diff = git(work, "diff", "--no-color", `${cleanBase}...HEAD`);

  // Rerun on the unchanged PR head clears the conflict handoff and defer label
  const cleared = await run();
  assert.equal(calls.fix, 1);
  assert.equal(calls.review, 1);
  assert.equal(cleared.skipped, undefined);
  assert.equal(cleared.deferred, 0);
  assert.ok(!store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "success");
  const clearedSummary = store.comments.at(-1);
  assert.deepEqual(readMarker(clearedSummary?.body ?? "")?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [],
  });

  // Subsequent idle rerun skips without duplicating the summary
  const idle = await run();
  assert.ok(idle.skipped);
  assert.equal(idle.deferred, 0);
  assert.equal(store.comments.at(-1), clearedSummary);

  // A new base conflict on the same head is attempted fresh and reports only the new deferral
  createBaseConflict(work, store, "export function grow(n) {\n  return n + 3;\n}\n");
  const secondDeferred = await run();
  assert.equal(calls.fix, 2);
  assert.equal(secondDeferred.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "failure");
  const conflictComments = store.comments.filter(
    (comment) => readMarker(comment.body)?.kind === "conflict-fix",
  );
  assert.equal(conflictComments.length, 2);
  assert.deepEqual(readMarker(store.comments.at(-1)?.body ?? "")?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [{ kind: "conflict", commentId: conflictComments[1].id }],
  });
});

test("retires a deferred conflict handoff when retargeted to a clean base without a PR commit", async () => {
  const { store, work, calls, run } = setup(
    {
      fix: [() => ({ action: "defer", body: "Conflicts with main." })],
    },
    {
      seed: (s) => {
        s.pr.labels = ["autofix"];
      },
    },
  );
  const startHead = store.pr.headSha;
  const cleanRelease = store.pr.baseSha;
  git(work, "branch", "release", cleanRelease);
  git(work, "push", "--quiet", "origin", "release");

  // Conflict against main is deferred
  createBaseConflict(work, store);
  const first = await run();
  assert.equal(calls.fix, 1);
  assert.equal(first.deferred, 1);
  assert.ok(store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "failure");

  // Retarget the PR to the clean release branch without pushing a new PR commit
  store.pr.baseRef = "release";
  store.pr.baseSha = cleanRelease;
  store.diff = git(work, "diff", "--no-color", `${cleanRelease}...HEAD`);

  const second = await run();
  assert.equal(calls.fix, 1);
  assert.equal(second.skipped, undefined);
  assert.equal(second.deferred, 0);
  assert.ok(!store.pr.labels.includes("needs-author"));
  assert.equal(store.statuses?.[startHead].state, "success");
  const summary = readMarker(store.comments.at(-1)?.body ?? "");
  assert.equal(summary?.baseRef, "release");
  assert.deepEqual(summary?.handoff, {
    version: 1,
    pr: store.pr.number,
    items: [],
  });

  // Idle rerun on the retargeted clean base skips
  const third = await run();
  assert.ok(third.skipped);
  assert.equal(third.deferred, 0);
});

test("fails explicitly instead of skipping idle when mergeability is unknown on a conflict wake-up or forge-reported conflict", async () => {
  const options: { reason?: string } = {};
  const { store, work, origin, calls, run } = setup(
    {
      review: [{ summary: "Initial review looks good.", findings: [] }],
    },
    options,
  );
  const startHead = store.pr.headSha;
  const initial = await run();
  assert.equal(calls.review, 1);
  assert.equal(initial.deferred, 0);

  // Base advances with a conflicting change, then run from a shallow checkout lacking a merge base
  const baseSha = createBaseConflict(work, store);
  const shallowDir = mkdtempSync(join(tmpdir(), "autoreview-conflict-shallow-"));
  git(shallowDir, "init", "--quiet");
  git(shallowDir, "fetch", "--quiet", "--depth", "1", `file://${origin}`, startHead, baseSha);
  git(shallowDir, "checkout", "--quiet", "--detach", startHead);

  // Explicit conflict wake-up fails instead of reporting ordinary idle success
  options.reason = "conflict";
  const wakeup = await run(shallowDir);
  assert.match(
    wakeup.stopped ?? "",
    /cannot determine mergeability against main: no common merge base/,
  );
  assert.equal(wakeup.skipped, undefined);
  assert.equal(store.statuses?.[startHead].state, "error");
  assert.equal(calls.fix, 0);

  // Even without reason=conflict, a forge-reported conflict with unknown mergeability stops loudly
  options.reason = undefined;
  store.pr.conflicting = true;
  const reported = await run(shallowDir);
  assert.match(
    reported.stopped ?? "",
    /cannot determine mergeability against main: no common merge base/,
  );
  assert.equal(reported.skipped, undefined);
  assert.equal(store.statuses?.[startHead].state, "error");

  // Missing base commit in the checkout is also distinguished from a clean merge
  store.pr.baseSha = "0".repeat(40);
  const missing = await run();
  assert.match(missing.stopped ?? "", /not in the checkout/);
  assert.equal(missing.skipped, undefined);
  assert.equal(store.statuses?.[startHead].state, "error");
});

test("explicit conflict wake-up fails when the forge reports conflicts that local baseSha does not reproduce", async () => {
  const options: { reason?: string } = {};
  const { store, calls, run } = setup(
    {
      review: [{ summary: "Initial review looks good.", findings: [] }],
    },
    options,
  );
  const startHead = store.pr.headSha;
  await run();
  assert.equal(calls.review, 1);

  // Simulate a stale baseSha (still an ancestor of head) alongside forge-reported conflicts
  options.reason = "conflict";
  store.pr.conflicting = true;
  const outcome = await run();
  assert.match(outcome.stopped ?? "", /forge reports merge conflicts against main/);
  assert.equal(outcome.skipped, undefined);
  assert.equal(store.statuses?.[startHead].state, "error");
  assert.equal(calls.fix, 0);
});

test("explicit conflict wake-up reports why an unresolved conflict was skipped under authorization or defer safeguards", async () => {
  // Case 1: deferLabel set on an already-reviewed conflicting PR
  const deferredEnv = setup(
    { review: [{ summary: "Initial review looks good.", findings: [] }] },
    { reason: "conflict" },
  );
  await deferredEnv.run();
  createBaseConflict(deferredEnv.work, deferredEnv.store);
  deferredEnv.store.pr.labels.push("needs-author");
  const skippedByLabel = await deferredEnv.run();
  assert.equal(skippedByLabel.stopped, undefined);
  assert.match(skippedByLabel.skipped ?? "", /skipped while needs-author is set/);
  assert.equal(deferredEnv.calls.fix, 0);
  assert.match(
    deferredEnv.store.statuses?.[deferredEnv.store.pr.headSha].description ?? "",
    /Skipped: merge conflicts against main skipped while needs-author is set/,
  );

  // Case 2: fixConflicts disabled in config
  const disabledEnv = setup(
    { review: [{ summary: "Initial review looks good.", findings: [] }] },
    { config: { fixConflicts: false }, reason: "conflict" },
  );
  await disabledEnv.run();
  createBaseConflict(disabledEnv.work, disabledEnv.store);
  const skippedByConfig = await disabledEnv.run();
  assert.equal(skippedByConfig.stopped, undefined);
  assert.match(skippedByConfig.skipped ?? "", /fixConflicts is false/);
  assert.equal(disabledEnv.calls.fix, 0);

  // Case 3: missing autofix label (reviewer-only PR)
  const reviewerOnlyEnv = setup(
    { review: [{ summary: "Initial review looks good.", findings: [] }] },
    {
      reason: "conflict",
      seed: (s) => {
        s.pr.labels = ["autoreview"];
      },
    },
  );
  await reviewerOnlyEnv.run();
  createBaseConflict(reviewerOnlyEnv.work, reviewerOnlyEnv.store);
  const skippedByRole = await reviewerOnlyEnv.run();
  assert.equal(skippedByRole.stopped, undefined);
  assert.match(skippedByRole.skipped ?? "", /requires the autofix label/);
  assert.equal(reviewerOnlyEnv.calls.fix, 0);

  // Case 4: confirmed clean merge on a conflict wake-up succeeds as ordinary idle
  const cleanEnv = setup(
    { review: [{ summary: "Initial review looks good.", findings: [] }] },
    { reason: "conflict" },
  );
  await cleanEnv.run();
  cleanEnv.store.pr.conflicting = false;
  const clean = await cleanEnv.run();
  assert.equal(clean.stopped, undefined);
  assert.equal(clean.conflictSkipped, undefined);
  assert.equal(clean.skipped, "nothing new to review or answer");
  assert.equal(cleanEnv.store.statuses?.[cleanEnv.store.pr.headSha].state, "success");

  // Case 5: unreviewed reviewer-only PR dispatched with reason=conflict runs review AND surfaces conflictSkipped
  const freshReviewEnv = setup(
    { review: [{ summary: "Looks fine otherwise.", findings: [] }] },
    {
      reason: "conflict",
      seed: (s) => {
        s.pr.labels = ["autoreview"];
      },
    },
  );
  createBaseConflict(freshReviewEnv.work, freshReviewEnv.store);
  const freshReview = await freshReviewEnv.run();
  assert.equal(freshReview.stopped, undefined);
  assert.equal(freshReview.skipped, undefined);
  assert.match(freshReview.conflictSkipped ?? "", /requires the autofix label/);
  assert.match(
    freshReviewEnv.store.statuses?.[freshReviewEnv.store.pr.headSha].description ?? "",
    /^Done: 0 resolved, 0 for the author; merge conflict resolution requires the autofix label$/,
  );

  // Case 6: idle run with an unrelated deferred thread keeps the deferred count AND surfaces conflictSkipped
  const unrelatedDeferredEnv = setup(
    {
      review: [
        {
          summary: "Needs author decision.",
          findings: [
            {
              path: "a.ts",
              line: 2,
              severity: "major",
              body: "Confirm desired behavior.",
              forAuthor: false,
            },
          ],
        },
      ],
      fix: [() => ({ action: "defer", body: "Needs author decision on a.ts." })],
    },
    { reason: "conflict" },
  );
  await unrelatedDeferredEnv.run();
  createBaseConflict(unrelatedDeferredEnv.work, unrelatedDeferredEnv.store);
  const idleWithDeferred = await unrelatedDeferredEnv.run();
  assert.equal(idleWithDeferred.stopped, undefined);
  assert.equal(idleWithDeferred.deferred, 1);
  assert.match(idleWithDeferred.conflictSkipped ?? "", /skipped while needs-author is set/);
  assert.match(
    unrelatedDeferredEnv.store.statuses?.[unrelatedDeferredEnv.store.pr.headSha].description ?? "",
    /^No new review: 1 still for the author; merge conflicts against main skipped while needs-author is set$/,
  );
});

test("unknown mergeability on a conflict wake-up fails loudly even when the same head already has a conflict deferral", async () => {
  const options: { reason?: string } = {};
  const { store, work, origin, run } = setup(
    {
      review: [{ summary: "Initial review looks good.", findings: [] }],
      fix: [() => ({ action: "defer", body: "Needs author decision on a.ts." })],
    },
    options,
  );
  const startHead = store.pr.headSha;
  await run();

  // First conflict run posts a conflict deferral on startHead
  const baseSha = createBaseConflict(work, store);
  const first = await run();
  assert.equal(first.deferred, 1);
  const deferralsBefore = store.comments.filter(
    (c) => readMarker(c.body)?.kind === "conflict-fix",
  ).length;
  assert.equal(deferralsBefore, 1);

  // Re-dispatching the same head with reason=conflict from a shallow checkout stops loudly without duplicating the deferral
  const shallowDir = mkdtempSync(join(tmpdir(), "autoreview-conflict-shallow-deferred-"));
  git(shallowDir, "init", "--quiet");
  git(shallowDir, "fetch", "--quiet", "--depth", "1", `file://${origin}`, startHead, baseSha);
  git(shallowDir, "checkout", "--quiet", "--detach", startHead);
  options.reason = "conflict";
  const second = await run(shallowDir);
  assert.match(
    second.stopped ?? "",
    /cannot determine mergeability against main: no common merge base/,
  );
  assert.equal(store.statuses?.[startHead].state, "error");
  assert.equal(
    store.comments.filter((c) => readMarker(c.body)?.kind === "conflict-fix").length,
    deferralsBefore,
  );
});

test("deliberate revalidates prepared PR snapshots against refreshed target, base, head, and role labels", async () => {
  // Retargeting baseRef during checkout preparation stops and replaces a prior success status with error
  const retargetOptions: {
    prepared?: { headSha: string; baseRef: string; baseSha: string };
  } = {};
  const retarget = setup(
    { review: [{ summary: "Initial review looks good.", findings: [] }] },
    retargetOptions,
  );
  const retargetHead = retarget.store.pr.headSha;
  await retarget.run();
  assert.equal(retarget.calls.review, 1);
  assert.equal(retarget.store.statuses?.[retargetHead].state, "success");

  retargetOptions.prepared = {
    headSha: retargetHead,
    baseRef: "main",
    baseSha: retarget.store.pr.baseSha,
  };
  retarget.store.pr.baseRef = "release";
  const retargeted = await retarget.run();
  assert.match(
    retargeted.stopped ?? "",
    /target branch changed from main to release during checkout preparation/,
  );
  assert.equal(retarget.calls.review, 1);
  assert.equal(retarget.calls.fix, 0);
  assert.equal(retarget.store.statuses?.[retargetHead].state, "error");
  assert.equal(
    retarget.store.statuses?.[retargetHead].description,
    `Stopped: ${retargeted.stopped}`,
  );

  // Base advancing during preparation to a missing conflicting commit stops instead of reporting idle success
  const baseMoveOptions: {
    prepared?: { headSha: string; baseRef: string; baseSha: string };
    reason?: string;
  } = {};
  const baseMove = setup(
    { review: [{ summary: "Initial review looks good.", findings: [] }] },
    baseMoveOptions,
  );
  const baseMoveHead = baseMove.store.pr.headSha;
  const cleanPreparedBase = baseMove.store.pr.baseSha;
  await baseMove.run();
  assert.equal(baseMove.calls.review, 1);
  assert.equal(baseMove.store.statuses?.[baseMoveHead].state, "success");

  // Advance main in a separate clone so the newer conflicting commit is absent from baseMove.work
  const remoteClone = mkdtempSync(join(tmpdir(), "autoreview-conflict-remote-base-"));
  git(remoteClone, "clone", "--quiet", `file://${baseMove.origin}`, ".");
  git(remoteClone, "config", "user.name", "Test");
  git(remoteClone, "config", "user.email", "test@example.com");
  git(remoteClone, "checkout", "--quiet", "main");
  writeFileSync(join(remoteClone, TARGET), "export function grow(n) {\n  return n + n;\n}\n");
  git(remoteClone, "add", TARGET);
  git(remoteClone, "commit", "--quiet", "-m", "Conflicting update on main");
  const missingNewerBase = git(remoteClone, "rev-parse", "HEAD");
  git(remoteClone, "push", "--quiet", "origin", "main");
  assert.equal(await new Checkout(baseMove.work).hasCommit(missingNewerBase), false);

  baseMoveOptions.reason = "conflict";
  baseMoveOptions.prepared = {
    headSha: baseMoveHead,
    baseRef: "main",
    baseSha: cleanPreparedBase,
  };
  baseMove.store.pr.baseSha = missingNewerBase;
  baseMove.store.pr.conflicting = true;
  const baseMoved = await baseMove.run();
  assert.match(
    baseMoved.stopped ?? "",
    /main moved during checkout preparation; rerun on the new base/,
  );
  assert.equal(baseMoved.skipped, undefined);
  assert.equal(baseMove.calls.review, 1);
  assert.equal(baseMove.calls.fix, 0);
  assert.equal(baseMove.store.statuses?.[baseMoveHead].state, "error");
  assert.equal(
    baseMove.store.statuses?.[baseMoveHead].description,
    `Stopped: ${baseMoved.stopped}`,
  );

  // Head moving during checkout preparation reports the error status on the prepared head, not the new head
  const headMoveOptions: {
    prepared?: { headSha: string; baseRef: string; baseSha: string };
  } = {};
  const headMove = setup(
    { review: [{ summary: "Should not run.", findings: [] }] },
    headMoveOptions,
  );
  const preparedHead = headMove.store.pr.headSha;
  const newerHead = "1".repeat(40);
  headMoveOptions.prepared = {
    headSha: preparedHead,
    baseRef: "main",
    baseSha: headMove.store.pr.baseSha,
  };
  headMove.store.pr.headSha = newerHead;
  const headMoved = await headMove.run();
  assert.match(
    headMoved.stopped ?? "",
    /ferns moved during checkout preparation; review the new head/,
  );
  assert.equal(headMove.calls.review, 0);
  assert.equal(headMove.calls.fix, 0);
  assert.equal(headMove.store.statuses?.[preparedHead].state, "error");
  assert.equal(headMove.store.statuses?.[newerHead], undefined);

  // Removing the autofix label during checkout preparation is honored immediately
  const relabelOptions: {
    prepared?: { headSha: string; baseRef: string; baseSha: string };
    reason?: string;
  } = { reason: "conflict" };
  const relabel = setup({ review: [{ summary: "Reviewed.", findings: [] }] }, relabelOptions);
  createBaseConflict(relabel.work, relabel.store);
  relabelOptions.prepared = {
    headSha: relabel.store.pr.headSha,
    baseRef: relabel.store.pr.baseRef,
    baseSha: relabel.store.pr.baseSha,
  };
  relabel.store.pr.labels = ["autoreview"];
  const relabeled = await relabel.run();
  assert.equal(relabeled.stopped, undefined);
  assert.equal(relabel.calls.fix, 0);
  assert.match(relabeled.conflictSkipped ?? "", /requires the autofix label/);
});
