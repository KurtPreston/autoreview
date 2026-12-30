import "./scratch.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULTS } from "../src/config.ts";
import type { Forge, PullRequest } from "../src/forge.ts";
import { Checkout } from "../src/git.ts";
import { wakeConflicts, workflowFile } from "../src/wake.ts";

/** Run git in a directory and return trimmed stdout. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/** Build a bare origin + local checkout with main advanced past two PR branches (one conflicting, one clean). */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "autoreview-wake-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  execFileSync("git", ["init", "--bare", "--quiet", "-b", "main", origin]);
  execFileSync("git", ["clone", "--quiet", origin, work]);
  git(work, "config", "user.name", "tester");
  git(work, "config", "user.email", "tester@example.com");

  // Initial commit on main
  writeFileSync(join(work, "shared.txt"), "base\n");
  writeFileSync(join(work, "other.txt"), "other\n");
  git(work, "add", ".");
  git(work, "commit", "--quiet", "-m", "initial");
  git(work, "push", "--quiet", "origin", "main");

  // PR #1: edits shared.txt (will conflict with main)
  git(work, "checkout", "--quiet", "-b", "conflict-pr");
  writeFileSync(join(work, "shared.txt"), "from pr 1\n");
  git(work, "commit", "--quiet", "-am", "pr 1 edit");
  const conflictSha = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "HEAD:refs/pull/1/head");

  // PR #2: edits other.txt (merges cleanly with main)
  git(work, "checkout", "--quiet", "-b", "clean-pr", "main");
  writeFileSync(join(work, "other.txt"), "from pr 2\n");
  git(work, "commit", "--quiet", "-am", "pr 2 edit");
  const cleanSha = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "HEAD:refs/pull/2/head");

  // Advance main on shared.txt so PR #1 conflicts while PR #2 stays clean
  git(work, "checkout", "--quiet", "main");
  writeFileSync(join(work, "shared.txt"), "from main\n");
  git(work, "commit", "--quiet", "-am", "main edit");
  const baseSha = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "main");

  return { checkout: new Checkout(work), baseSha, conflictSha, cleanSha };
}

function pr(
  overrides: Partial<PullRequest> & { number: number; headSha: string; baseSha: string },
): PullRequest {
  return {
    title: `PR #${overrides.number}`,
    body: "",
    author: "alice",
    draft: false,
    state: "open",
    labels: ["autofix"],
    headRef: `branch-${overrides.number}`,
    headBranch: `branch-${overrides.number}`,
    baseRef: "main",
    ...overrides,
  };
}

function stubForge(
  pulls: PullRequest[],
  options: { stackParent?: number } = {},
): {
  forge: Forge;
  dispatches: Array<{ workflow: string; ref: string; inputs?: Record<string, string> }>;
} {
  const dispatches: Array<{ workflow: string; ref: string; inputs?: Record<string, string> }> = [];
  const forge = {
    openPullRequests: async () => pulls,
    stackParent: async () => options.stackParent,
    dispatch: async (workflow: string, ref: string, inputs?: Record<string, string>) => {
      dispatches.push({ workflow, ref, inputs });
    },
  } as unknown as Forge;
  return { forge, dispatches };
}

test("workflowFile extracts the workflow basename from GITHUB_WORKFLOW_REF", () => {
  assert.equal(
    workflowFile("KurtPreston/bekk/.github/workflows/autoreview.yml@refs/heads/main"),
    "autoreview.yml",
  );
  assert.equal(
    workflowFile("o/r/.gitea/workflows/custom-review.yaml@refs/heads/main"),
    "custom-review.yaml",
  );
  assert.equal(workflowFile(undefined), "autoreview.yml");
  assert.equal(workflowFile("unexpected"), "autoreview.yml");
});

test("wakeConflicts dispatches only eligible conflicting PRs and skips clean, deferred, unlabelled, and fork PRs", async () => {
  const { checkout, baseSha, conflictSha, cleanSha } = fixture();
  const pulls = [
    pr({ number: 1, headSha: conflictSha, baseSha, labels: ["autoreview", "autofix"] }),
    pr({ number: 2, headSha: cleanSha, baseSha, labels: ["autofix"] }),
    pr({ number: 3, headSha: conflictSha, baseSha, labels: ["autofix", "needs-author"] }),
    pr({ number: 4, headSha: conflictSha, baseSha, labels: ["autoreview"] }),
    pr({ number: 5, headSha: conflictSha, baseSha, labels: ["autofix"], headBranch: undefined }),
  ];
  const { forge, dispatches } = stubForge(pulls);
  const logs: string[] = [];

  const woken = await wakeConflicts({
    forge,
    checkout,
    base: "main",
    workflow: "autoreview.yml",
    config: DEFAULTS,
    log: (message) => logs.push(message),
  });

  assert.deepEqual(woken, [1]);
  assert.deepEqual(dispatches, [
    { workflow: "autoreview.yml", ref: "main", inputs: { pr: "1", reason: "conflict" } },
  ]);
});

test("wakeConflicts respects fixConflicts: false, waitForStack, and dryRun", async () => {
  const { checkout, baseSha, conflictSha } = fixture();
  const pulls = [pr({ number: 1, headSha: conflictSha, baseSha })];

  // Disabled via fixConflicts: false
  const disabled = stubForge(pulls);
  assert.deepEqual(
    await wakeConflicts({
      forge: disabled.forge,
      checkout,
      base: "main",
      workflow: "autoreview.yml",
      config: { ...DEFAULTS, fixConflicts: false },
      log: () => {},
    }),
    [],
  );
  assert.equal(disabled.dispatches.length, 0);

  // Skipped when base branch is itself an open stack parent
  const stacked = stubForge(pulls, { stackParent: 99 });
  assert.deepEqual(
    await wakeConflicts({
      forge: stacked.forge,
      checkout,
      base: "main",
      workflow: "autoreview.yml",
      config: DEFAULTS,
      log: () => {},
    }),
    [],
  );
  assert.equal(stacked.dispatches.length, 0);

  // Dry run reports the PR without calling dispatch
  const dry = stubForge(pulls);
  assert.deepEqual(
    await wakeConflicts({
      forge: dry.forge,
      checkout,
      base: "main",
      workflow: "autoreview.yml",
      config: DEFAULTS,
      dryRun: true,
      log: () => {},
    }),
    [1],
  );
  assert.equal(dry.dispatches.length, 0);
});
