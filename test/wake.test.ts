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
  assert.equal(workflowFile(""), "autoreview.yml");
  assert.equal(workflowFile("unexpected"), "autoreview.yml");
});

test("wakeConflicts dispatches only eligible conflicting PRs and skips clean, deferred, unlabelled, and fork PRs", async () => {
  const { checkout, baseSha, conflictSha, cleanSha } = fixture();
  git(checkout.dir, "push", "--quiet", "origin", `${conflictSha}:refs/pull/3/head`);
  git(checkout.dir, "push", "--quiet", "origin", `${conflictSha}:refs/pull/4/head`);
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
    log: (message) => logs.push(message),
  });

  assert.deepEqual(woken, [1]);
  assert.deepEqual(dispatches, [
    { workflow: "autoreview.yml", ref: "main", inputs: { pr: "1", reason: "conflict" } },
  ]);
  assert.deepEqual(logs, ["dispatched autoreview.yml on main for #1 (1 file)"]);
});

test("wakeConflicts respects fixConflicts: false, waitForStack, and dryRun", async () => {
  const { checkout, baseSha, conflictSha } = fixture();
  const pulls = [pr({ number: 1, headSha: conflictSha, baseSha })];

  // Disabled via operator config override (fixConflicts: false)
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
      dryRun: true,
      log: () => {},
    }),
    [1],
  );
  assert.equal(dry.dispatches.length, 0);
});

test("wakeConflicts isolates merge-tree failures so later conflicting PRs are still dispatched", async () => {
  const { checkout, baseSha, conflictSha } = fixture();
  // Push a second conflicting PR ref pointing at the same conflicting commit
  git(checkout.dir, "push", "--quiet", "origin", `${conflictSha}:refs/pull/6/head`);
  const pulls = [
    pr({ number: 1, headSha: conflictSha, baseSha }),
    pr({ number: 6, headSha: conflictSha, baseSha }),
  ];
  const { forge, dispatches } = stubForge(pulls);
  const logs: string[] = [];

  const original = checkout.conflictingFiles.bind(checkout);
  let calls = 0;
  checkout.conflictingFiles = async (head, base) => {
    calls++;
    if (calls === 1) {
      throw new Error("git merge-tree maxBuffer length exceeded");
    }
    return original(head, base);
  };

  const woken = await wakeConflicts({
    forge,
    checkout,
    base: "main",
    workflow: "autoreview.yml",
    log: (message) => logs.push(message),
  });

  assert.deepEqual(woken, [6]);
  assert.deepEqual(dispatches, [
    { workflow: "autoreview.yml", ref: "main", inputs: { pr: "6", reason: "conflict" } },
  ]);
  assert.ok(logs.some((line) => line.includes("#1") && line.includes("maxBuffer")));
});

test("wakeConflicts checks the fetched pull ref rather than a stale listed headSha", async () => {
  const { checkout, baseSha, conflictSha, cleanSha } = fixture();
  // List response reports stale heads: PR #1 was clean (now conflicting), PR #2 was conflicting (now clean)
  const pulls = [
    pr({ number: 1, headSha: cleanSha, baseSha }),
    pr({ number: 2, headSha: conflictSha, baseSha }),
  ];
  const { forge, dispatches } = stubForge(pulls);

  const woken = await wakeConflicts({
    forge,
    checkout,
    base: "main",
    workflow: "autoreview.yml",
    log: () => {},
  });

  assert.deepEqual(woken, [1]);
  assert.deepEqual(dispatches, [
    { workflow: "autoreview.yml", ref: "main", inputs: { pr: "1", reason: "conflict" } },
  ]);
});

test("wakeConflicts evaluates each PR head's config unless an operator config override is supplied", async () => {
  const root = mkdtempSync(join(tmpdir(), "autoreview-wake-config-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  execFileSync("git", ["init", "--bare", "--quiet", "-b", "main", origin]);
  execFileSync("git", ["clone", "--quiet", origin, work]);
  git(work, "config", "user.name", "tester");
  git(work, "config", "user.email", "tester@example.com");

  // Base disables conflict fixing in its root config
  writeFileSync(join(work, "shared.txt"), "base\n");
  writeFileSync(join(work, ".autoreview.json"), JSON.stringify({ fixConflicts: false }) + "\n");
  git(work, "add", ".");
  git(work, "commit", "--quiet", "-m", "initial with fixConflicts false");
  git(work, "push", "--quiet", "origin", "main");

  const makeConflictingPr = (
    number: number,
    configJson?: Record<string, unknown>,
  ): { sha: string } => {
    git(work, "checkout", "--quiet", "-b", `pr-${number}`, "main");
    writeFileSync(join(work, "shared.txt"), `from pr ${number}\n`);
    if (configJson !== undefined) {
      writeFileSync(join(work, ".autoreview.json"), JSON.stringify(configJson) + "\n");
    }
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", `pr ${number}`);
    const sha = git(work, "rev-parse", "HEAD");
    git(work, "push", "--quiet", "origin", `HEAD:refs/pull/${number}/head`);
    return { sha };
  };

  // PR #1 enables conflict fixing; PR #2 inherits false; PR #3 customizes fixLabel;
  // PR #4 customizes deferLabel; PR #5 enables conflict fixing but lacks its configured fixLabel
  const pr1 = makeConflictingPr(1, { fixConflicts: true });
  const pr2 = makeConflictingPr(2);
  const pr3 = makeConflictingPr(3, { fixConflicts: true, fixLabel: "bot-fix" });
  const pr4 = makeConflictingPr(4, { fixConflicts: true, deferLabel: "hold" });
  const pr5 = makeConflictingPr(5, { fixConflicts: true, fixLabel: "bot-fix" });

  // Advance main on shared.txt and keep fixConflicts: false on base
  git(work, "checkout", "--quiet", "main");
  writeFileSync(join(work, "shared.txt"), "from main\n");
  git(work, "commit", "--quiet", "-am", "main edit");
  const baseSha = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "main");

  const pulls = [
    pr({ number: 1, headSha: pr1.sha, baseSha, labels: ["autofix"] }),
    pr({ number: 2, headSha: pr2.sha, baseSha, labels: ["autofix"] }),
    pr({ number: 3, headSha: pr3.sha, baseSha, labels: ["bot-fix"] }),
    pr({ number: 4, headSha: pr4.sha, baseSha, labels: ["autofix", "hold"] }),
    pr({ number: 5, headSha: pr5.sha, baseSha, labels: ["autoreview"] }),
  ];

  // Without an operator config override, each PR's own head config decides eligibility
  const checkout = new Checkout(work);
  const perHead = stubForge(pulls);
  const perHeadLogs: string[] = [];
  const woken = await wakeConflicts({
    forge: perHead.forge,
    checkout,
    base: "main",
    workflow: "autoreview.yml",
    log: (message) => perHeadLogs.push(message),
  });
  assert.deepEqual(woken, [1, 3]);
  assert.ok(!perHeadLogs.some((line) => line.startsWith("skipping ")));

  // Converse: when base enables fixConflicts, a PR whose head disables it is still skipped
  writeFileSync(join(work, ".autoreview.json"), JSON.stringify({ fixConflicts: true }) + "\n");
  git(work, "commit", "--quiet", "-am", "main enables fixConflicts");
  const enabledBaseSha = git(work, "rev-parse", "HEAD");
  git(work, "push", "--quiet", "origin", "main");
  const conversePulls = pulls.map((entry) => ({ ...entry, baseSha: enabledBaseSha }));
  const converse = stubForge(conversePulls);
  assert.deepEqual(
    await wakeConflicts({
      forge: converse.forge,
      checkout,
      base: "main",
      workflow: "autoreview.yml",
      log: () => {},
    }),
    [1, 3],
  );

  // With an explicit operator config override, PR head configs are ignored
  const overridden = stubForge(pulls);
  const wokenOverridden = await wakeConflicts({
    forge: overridden.forge,
    checkout,
    base: "main",
    workflow: "autoreview.yml",
    config: { ...DEFAULTS, fixConflicts: true },
    log: () => {},
  });
  assert.deepEqual(wokenOverridden, [1, 2, 4]);
});
