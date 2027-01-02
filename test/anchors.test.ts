import "./scratch.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DiffTooLargeError } from "../src/forge.ts";
import { MemoryForge, snapshot } from "../src/memory.ts";
import type { Answer } from "../src/schemas.ts";
import {
  FILE,
  finding,
  fix,
  git,
  key,
  reply,
  seedFinding,
  setup,
  verdict,
  type Setup,
} from "./harness.ts";

const LINES = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);

/** Commit README.md with one line changed on a branch, then detach. */
function readme(work: string, branch: string, change: (lines: string[]) => void): void {
  git(work, "checkout", "--quiet", branch);
  const lines = [...LINES];
  if (branch === "ferns") {
    lines[11] = "line 12, from ferns";
  }
  change(lines);
  writeFileSync(join(work, "README.md"), `${lines.join("\n")}\n`);
  git(work, "commit", "--quiet", "-am", `README on ${branch}`);
}

/** Merge main into ferns, and point the pull request at the result. */
function mergeMain(s: Setup): void {
  git(s.work, "checkout", "--quiet", "ferns");
  git(s.work, "merge", "--quiet", "--no-edit", "main");
  git(s.work, "checkout", "--quiet", "--detach");
  s.store.pr.headSha = git(s.work, "rev-parse", "HEAD");
  s.store.diff = git(s.work, "diff", "main...HEAD");
}

test("a finding on a line only a merge from the base changed isn't posted inline", async () => {
  const s = setup({
    review: [
      { summary: "Looks fine.", findings: [] },
      {
        summary: "One concern.",
        findings: [
          { path: "README.md", line: 1, severity: "major", body: "Odd line.", forAuthor: true },
        ],
      },
    ],
  });

  // main grows the README, and the pull request changes its last line
  readme(s.work, "main", () => {});
  mergeMain(s);
  readme(s.work, "ferns", () => {});
  mergeMain(s);
  await s.run();

  // main then changes the README's first line, and the branch merges it
  readme(s.work, "main", (lines) => (lines[0] = "line 1, from main"));
  mergeMain(s);
  await s.run();

  // The finding on main's line has no thread; it's a note in the review instead
  assert.equal(s.calls.review, 2);
  assert.equal(
    s.store.threads.find((t) => t.path === "README.md"),
    undefined,
  );
  const review = s.store.comments.filter((c) => c.body.includes('"kind":"review"')).at(-1);
  assert.match(review?.body ?? "", /Outside the diff[\s\S]*`README\.md:1`/);
});

test("a finding on a line added by the fixer targets the pushed commit", async (t) => {
  const reviews = t.mock.method(MemoryForge.prototype, "review");
  const { store, origin, run } = setup({
    review: [{ summary: "One problem.", findings: [finding] }],
    fix: [fix("n > 0\n    ? n * 2\n    : 0"), reply],
    verify: [
      (keys) => ({
        ...verdict("resolved")(keys),
        findings: [{ ...finding, line: 4, body: "Negative inputs now return zero." }],
      }),
      verdict("resolved"),
    ],
  });

  // Like the host, show new lines only once the fixer has pushed them.
  store.liveDiff = async () => git(origin, "diff", "main...ferns");
  await run();
  const pushed = git(origin, "rev-parse", "ferns");
  assert.notEqual(pushed, store.pr.headSha);
  assert.deepEqual(
    reviews.mock.calls.map(({ arguments: [, review] }) => review.commit),
    [store.pr.headSha, pushed],
  );
});

test("in a dry run, a verify finding on a line a fix added is posted inline", async () => {
  const added = "export function shrink(n) {\n  return n / 2;\n}\n";
  const s = setup(
    {
      fix: [
        (dir): Answer => {
          writeFileSync(join(dir, "a.ts"), `${FILE}\n${added}`);
          return { action: "fix", body: "Added shrink.", commit: "Add shrink" };
        },
        reply,
      ],
      verify: [
        (keys) => ({
          threads: keys.map((k) => ({
            key: k,
            verdict: "resolved",
            body: "Fixed.",
          })),
          findings: [
            {
              path: "a.ts",
              line: 6,
              severity: "minor",
              body: "Halving rounds.",
              forAuthor: false,
            },
          ],
        }),
        verdict("resolved"),
      ],
    },
    { seed: seedFinding, dryRun: true },
  );
  await s.run();

  // The fix is only in the checkout, but the finding on its line still gets a thread
  assert.notEqual(s.store.pr.headSha, git(s.work, "rev-parse", "HEAD"));
  assert.match(git(s.work, "ls-remote", "origin", "ferns"), new RegExp(`^${s.store.pr.headSha}`));
  assert.ok(s.store.threads.some((t) => t.key === key));
  assert.ok(s.store.threads.some((t) => t.key === "a.ts:+6"));
});

test("when the forge diff is too large, the loop falls back to local git diff and posts findings in the summary", async () => {
  const s = setup({
    review: [{ summary: "Found one bug.", findings: [finding] }],
  });
  s.store.diffUnavailable = true;
  s.store.diff = "";

  const outcome = await s.run();
  assert.equal(outcome.skipped, undefined);
  assert.equal(s.calls.review, 1);
  assert.match(s.reviews[0], /\+  return n \* 2;/);
  assert.equal(s.store.threads.length, 0);
  const review = s.store.comments.find((c) => c.body.includes('"kind":"review"'));
  assert.match(review?.body ?? "", /Outside the diff, for the author:[\s\S]*`a\.ts:2`/);
});

test("snapshot records diffUnavailable when the forge refuses a large diff", async () => {
  const s = setup({});
  s.store.diffUnavailable = true;
  const source = new MemoryForge(s.store, "bot");

  const snap = await snapshot(source, 7);
  assert.equal(snap.diffUnavailable, true);
  assert.equal(snap.diff, "");
  await assert.rejects(new MemoryForge(snap, "bot").diff(), DiffTooLargeError);
});

test("recheck uses a three-dot range after a restack and a two-dot range on incremental commits", async () => {
  const verifyTasks: string[] = [];
  const s = setup(
    {
      review: [
        { summary: "Defer to author.", findings: [{ ...finding, forAuthor: true }] },
        { summary: "Still fine.", findings: [] },
        { summary: "Done.", findings: [] },
      ],
      verify: [
        (keys, task) => {
          verifyTasks.push(task);
          return verdict("defer")(keys);
        },
        (keys, task) => {
          verifyTasks.push(task);
          return verdict("resolved")(keys);
        },
      ],
    },
    { config: { defer: "blocking" } },
  );
  await s.run();

  // After a restack (rewritten head), newChanges falls back to the three-dot PR diff
  git(s.work, "checkout", "--quiet", "ferns");
  writeFileSync(join(s.work, "a.ts"), "export function grow(n) {\n  return n * 3;\n}\n");
  git(s.work, "commit", "--quiet", "--amend", "-am", "Restacked");
  git(s.work, "checkout", "--quiet", "--detach");
  const restacked = git(s.work, "rev-parse", "HEAD");
  s.store.pr.headSha = restacked;
  s.store.diff = `${git(s.work, "diff", "main...HEAD")}diff --git a/big.ts b/big.ts\npatch omitted (+25000/-0)\n`;
  await s.run();

  assert.equal(verifyTasks.length, 1);
  assert.match(verifyTasks[0], new RegExp(`git diff ${s.store.pr.baseSha}\\.\\.\\.HEAD -- <path>`));
  assert.doesNotMatch(
    verifyTasks[0],
    new RegExp(`git diff ${s.store.pr.baseSha}\\.\\.HEAD -- <path>`),
  );

  // On an incremental commit, recheck uses the two-dot range from the previous reviewed head
  git(s.work, "checkout", "--quiet", "ferns");
  writeFileSync(join(s.work, "big.ts"), `${"export const x = 1;\n".repeat(10_000)}`);
  git(s.work, "add", "big.ts");
  git(s.work, "commit", "--quiet", "-m", "Add big file");
  git(s.work, "checkout", "--quiet", "--detach");
  s.store.pr.headSha = git(s.work, "rev-parse", "HEAD");
  s.store.diff = git(s.work, "diff", "main...HEAD");
  await s.run();

  assert.equal(verifyTasks.length, 2);
  assert.match(verifyTasks[1], new RegExp(`git diff ${restacked}\\.\\.HEAD -- <path>`));
});
