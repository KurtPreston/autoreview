import "./scratch.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { assembleDiff, BoundedDiffCollector, diffStats, formatDiff } from "../src/diff.ts";
import { changedFiles, Checkout, commentFingerprint, diffLines, seedCheckout } from "../src/git.ts";
import { compose, plainText, readMarker } from "../src/markers.ts";
import { spawnGroup, stopGroup, type Execution } from "../src/processes.ts";
import { ownPush } from "../src/trigger.ts";

const DIFF = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1,3 +1,4 @@",
  " one",
  "-two",
  "+2",
  "+++ looks like a header",
  " three",
  "diff --git a/gone.ts b/gone.ts",
  "--- a/gone.ts",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-bye",
  "diff --git a/new.ts b/new.ts",
  "--- /dev/null",
  "+++ b/new.ts",
  "@@ -0,0 +1 @@",
  "+hello",
].join("\n");

test("diff lines cover added and context lines on the new side", () => {
  const lines = diffLines(DIFF);
  assert.deepEqual([...(lines.get("a.ts") ?? [])], [1, 2, 3, 4]);
  assert.deepEqual([...(lines.get("new.ts") ?? [])], [1]);
  assert.equal(lines.has("gone.ts"), false);
  assert.equal(lines.has("looks like a header"), false);

  // Without context, only added lines
  assert.deepEqual([...(diffLines(DIFF, false).get("a.ts") ?? [])], [2, 3]);
});

test("changed files include those only git's extended headers name, and quoted paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "autoreview-git-"));
  execFileSync("git", ["init", "--quiet", dir]);
  const checkout = new Checkout(dir);
  await checkout.git("config", "user.name", "Test");
  await checkout.git("config", "user.email", "test@example.com");
  await checkout.git("config", "core.quotePath", "true");
  writeFileSync(join(dir, "moved.txt"), "moved\n");
  writeFileSync(join(dir, "mode.sh"), "echo\n");
  writeFileSync(join(dir, "edited.ts"), "one\n-- a/fake.ts\n");
  writeFileSync(join(dir, "gone.bin"), Buffer.from([0, 1, 2]));
  await checkout.git("add", "-A");
  await checkout.git("commit", "--quiet", "-m", "Base");
  const base = await checkout.head();

  // A rename, a mode change, an empty file, binary files, paths git quotes, and hunk lines
  // that look like headers
  mkdirSync(join(dir, "pkg"));
  await checkout.git("mv", "moved.txt", "pkg/moved.txt");
  chmodSync(join(dir, "mode.sh"), 0o755);
  writeFileSync(join(dir, "empty.txt"), "");
  writeFileSync(join(dir, "new.bin"), Buffer.from([0, 3, 4]));
  writeFileSync(join(dir, "gone.bin"), Buffer.from([0, 5, 6]));
  writeFileSync(join(dir, "café.ts"), "x\n");
  writeFileSync(join(dir, "with space.ts"), "y\n");
  writeFileSync(join(dir, 'quote".ts'), "z\n");
  writeFileSync(join(dir, "edited.ts"), "one\n++ b/fake.ts\n");
  await checkout.git("add", "-A");
  await checkout.git("commit", "--quiet", "-m", "Change");
  const diff = await checkout.diff(base, await checkout.head());

  assert.deepEqual(changedFiles(diff).sort(), [
    "café.ts",
    "edited.ts",
    "empty.txt",
    "gone.bin",
    "mode.sh",
    "moved.txt",
    "new.bin",
    "pkg/moved.txt",
    'quote".ts',
    "with space.ts",
  ]);
  const lines = diffLines(diff);
  assert.deepEqual([...(lines.get("café.ts") ?? [])], [1]);
  assert.deepEqual([...(lines.get('quote".ts') ?? [])], [1]);
});

test("diffStats and formatDiff summarize truncated diffs without misreading hunk lines", () => {
  const diff = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,2 +1,3 @@",
    " keep",
    "-old",
    "+new",
    "+++ b/fake.ts",
    "diff --git a/old.ts b/moved.ts",
    "rename from old.ts",
    "rename to moved.ts",
    "diff --git a/large.bin b/large.bin",
  ].join("\n");

  assert.deepEqual(diffStats(diff), [
    { path: "a.ts", previousPath: undefined, added: 2, removed: 1, hasHunks: true, omitted: false },
    {
      path: "moved.ts",
      previousPath: "old.ts",
      added: 0,
      removed: 0,
      hasHunks: false,
      omitted: false,
    },
    {
      path: "large.bin",
      previousPath: undefined,
      added: 0,
      removed: 0,
      hasHunks: false,
      omitted: false,
    },
  ]);

  // Short diffs keep the plain fenced block
  assert.equal(
    formatDiff(diff, { limit: diff.length, range: "base...HEAD" }),
    `\`\`\`diff\n${diff}\n\`\`\``,
  );

  // Truncated diffs prepend file stats and targeted git diff instructions
  const formatted = formatDiff(diff, { limit: 60, range: "base...HEAD" });
  assert.match(formatted, /across 3 files, so only the first 60 characters/);
  assert.match(formatted, /git diff base\.\.\.HEAD -- <path>/);
  assert.match(formatted, /- `a\.ts` \(\+2\/-1\)/);
  assert.match(formatted, /- `moved\.ts` \(renamed from `old\.ts`, no patch hunks\)/);
  assert.match(formatted, /- `large\.bin` \(no patch hunks\)/);
  assert.match(formatted, /run git diff base\.\.\.HEAD -- <path> to inspect remaining files/);

  // Oversized file lists are capped with a pointer to git diff --stat
  const manyFiles = Array.from(
    { length: 1200 },
    (_, i) => `diff --git a/dir/sub/file-${i}.ts b/dir/sub/file-${i}.ts`,
  ).join("\n");
  const capped = formatDiff(manyFiles, { limit: 50, range: "base...HEAD" });
  assert.match(capped, /more files; run `git diff --stat base\.\.\.HEAD` for the full list/);
});

test("short reconstructed diffs with omitted patches direct local inspection without anchoring", () => {
  const diff = assembleDiff([
    {
      filename: "huge.ts",
      status: "added",
      additions: 25_000,
      deletions: 0,
      changes: 25_000,
    },
    {
      filename: "moved.ts",
      previous_filename: "orig.ts",
      status: "renamed",
      additions: 0,
      deletions: 0,
      changes: 0,
    },
  ]);

  assert.ok(diff.length < 1_000);
  assert.deepEqual(changedFiles(diff).sort(), ["huge.ts", "moved.ts", "orig.ts"]);
  assert.deepEqual(diffStats(diff), [
    {
      path: "huge.ts",
      previousPath: undefined,
      added: 25_000,
      removed: 0,
      hasHunks: false,
      omitted: true,
    },
    {
      path: "moved.ts",
      previousPath: "orig.ts",
      added: 0,
      removed: 0,
      hasHunks: false,
      omitted: false,
    },
  ]);
  assert.equal(diffLines(diff).size, 0);

  // Even when the reconstructed diff fits comfortably under the prompt limit, omitted files are flagged
  const formatted = formatDiff(diff, { limit: 150_000, range: "base...HEAD" });
  assert.match(formatted, /Patches were omitted for 1 file below/);
  assert.match(formatted, /git diff base\.\.\.HEAD -- <path>/);
  assert.match(formatted, /- `huge\.ts` \(\+25000\/-0, patch omitted\)/);
  assert.doesNotMatch(formatted, /- `moved\.ts`/);
});

test("prDiff streams bounded patches while keeping complete file discovery and stats", async () => {
  const dir = mkdtempSync(join(tmpdir(), "autoreview-prdiff-"));
  execFileSync("git", ["init", "--quiet", dir]);
  const checkout = new Checkout(dir);
  await checkout.git("config", "user.name", "Test");
  await checkout.git("config", "user.email", "test@example.com");
  writeFileSync(join(dir, "moved.txt"), "same\n");
  writeFileSync(join(dir, "small.ts"), "export const v = 1;\n");
  await checkout.git("add", "-A");
  await checkout.git("commit", "--quiet", "-m", "Base");
  const base = await checkout.head();

  // Add an oversized file (with a single long line and a fake header line), a small file, a rename,
  // and a binary file so the budget drops only the oversized file's patch
  writeFileSync(
    join(dir, "a-huge.ts"),
    [
      `export const blob = "${"x".repeat(400)}";`,
      "diff --git a/fake.ts b/fake.ts",
      ...Array.from({ length: 18 }, (_, i) => `export const n${i} = ${i};`),
    ].join("\n") + "\n",
  );
  writeFileSync(join(dir, "small.ts"), "export const v = 2;\n");
  await checkout.git("mv", "moved.txt", "renamed.txt");
  writeFileSync(join(dir, "data.bin"), Buffer.from([0, 1, 2, 3]));
  await checkout.git("add", "-A");
  await checkout.git("commit", "--quiet", "-m", "Big change");

  const bounded = await checkout.prDiff(base, "HEAD", { maxChars: 200 });
  assert.deepEqual(changedFiles(bounded).sort(), [
    "a-huge.ts",
    "data.bin",
    "moved.txt",
    "renamed.txt",
    "small.ts",
  ]);
  const stats = diffStats(bounded);
  const huge = stats.find((s) => s.path === "a-huge.ts");
  const small = stats.find((s) => s.path === "small.ts");
  assert.deepEqual(huge, {
    path: "a-huge.ts",
    previousPath: undefined,
    added: 20,
    removed: 0,
    hasHunks: false,
    omitted: true,
  });
  assert.deepEqual(small, {
    path: "small.ts",
    previousPath: undefined,
    added: 1,
    removed: 1,
    hasHunks: true,
    omitted: false,
  });

  // Omitted files cannot be anchored inline, while kept files still can
  const lines = diffLines(bounded);
  assert.equal(lines.has("a-huge.ts"), false);
  assert.deepEqual([...(lines.get("small.ts") ?? [])], [1]);

  // Even though the bounded diff is short, formatDiff still directs local inspection for a-huge.ts
  const formatted = formatDiff(bounded, { limit: 150_000, range: `${base}...HEAD` });
  assert.match(formatted, /Patches were omitted for 1 file below/);
  assert.match(formatted, /- `a-huge\.ts` \(\+20\/-0, patch omitted\)/);
  assert.match(formatted, new RegExp(`git diff ${base}\\.\\.\\.HEAD -- <path>`));
});

test("BoundedDiffCollector retains a file with 200,000 short lines within budget without overflowing arguments", () => {
  const count = 200_000;
  const collector = new BoundedDiffCollector(1024 * 1024);
  collector.push("diff --git a/many.txt b/many.txt");
  collector.push("--- /dev/null");
  collector.push("+++ b/many.txt");
  collector.push(`@@ -0,0 +1,${count} @@`);
  for (let i = 0; i < count; i++) {
    collector.push("+x");
  }
  const diff = collector.finish();
  assert.deepEqual(diffStats(diff), [
    {
      path: "many.txt",
      previousPath: undefined,
      added: count,
      removed: 0,
      hasHunks: true,
      omitted: false,
    },
  ]);
});

test("streaming git diffs work with a relative checkout directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "autoreview-rel-"));
  execFileSync("git", ["init", "--quiet", dir]);
  const checkout = new Checkout(relative(process.cwd(), dir));
  await checkout.git("config", "user.name", "Test");
  await checkout.git("config", "user.email", "test@example.com");
  writeFileSync(join(dir, "a.ts"), "export const v = 1;\n");
  await checkout.git("add", "-A");
  await checkout.git("commit", "--quiet", "-m", "Base");
  const base = await checkout.head();

  writeFileSync(join(dir, "a.ts"), "export const v = 2;\nexport const w = 3;\n");
  await checkout.git("add", "-A");
  await checkout.git("commit", "--quiet", "-m", "Change");
  const head = await checkout.head();

  assert.match(await checkout.diff(base, head), /\+export const w = 3;/);
  assert.match(await checkout.prDiff(base, head), /\+export const w = 3;/);
  const lines = await checkout.diffLines(`${base}..${head}`, { paths: ["a.ts"], context: false });
  assert.deepEqual([...(lines.get("a.ts") ?? [])], [1, 2]);
});

test("markers survive a round trip and hide from agents", () => {
  const body = compose("**Reviewer** · m · major", "Text with <!-- a comment -->.", {
    role: "reviewer",
    kind: "finding",
    value: "major",
  });
  assert.deepEqual(readMarker(body), { role: "reviewer", kind: "finding", value: "major" });
  assert.equal(plainText(body), "Text with <!-- a comment -->.");
  assert.equal(readMarker("A person's comment."), undefined);
});

test("autoreview's commits carry its trailer, and only its pushes skip a run", async () => {
  // A repository with one commit by a person
  const dir = mkdtempSync(join(tmpdir(), "autoreview-git-"));
  execFileSync("git", ["init", "--quiet", dir]);
  const checkout = new Checkout(dir);
  await checkout.git("config", "user.name", "Test");
  await checkout.git("config", "user.email", "test@example.com");
  writeFileSync(join(dir, "a.txt"), "one\n");
  await checkout.git("add", "-A");
  await checkout.git("commit", "--quiet", "-m", "By a person");
  const person = await checkout.head();

  // A fix commit made through the checkout, by the same identity
  writeFileSync(join(dir, "a.txt"), "two\n");
  const own = await checkout.commitAll("branch: Fix it", {
    comments: [
      { id: 42, body: "Fix overflow." },
      { id: 43, body: "Guard negatives." },
    ],
  });
  assert.ok(own);
  assert.equal(await checkout.isOwn(own), true);
  assert.equal(await checkout.isOwn(person), false);
  assert.equal(await checkout.git("log", "-1", "--format=%s"), "branch: Fix it\n");
  assert.deepEqual(await checkout.fixedComments(own), [
    {
      id: 42,
      fingerprint: commentFingerprint("Fix overflow."),
    },
    { id: 43, fingerprint: commentFingerprint("Guard negatives.") },
  ]);
  assert.deepEqual(await checkout.fixedComments(person), []);

  // An older or malformed ID-only trailer without a fingerprint does not qualify for recovery
  writeFileSync(join(dir, "a.txt"), "three\n");
  await checkout.git("add", "-A");
  await checkout.git(
    "commit",
    "--quiet",
    "-m",
    "Legacy trailer",
    "--trailer",
    "Autoreview: fixer",
    "--trailer",
    "Autoreview-Comment: 42",
  );
  const legacy = await checkout.head();
  assert.deepEqual(await checkout.fixedComments(legacy), []);

  // Only a push of autoreview's own commit is skipped, judged by the triggering commit when known
  assert.equal(await ownPush(checkout, own, { event: "synchronize" }), true);
  assert.equal(await ownPush(checkout, own, { event: "synchronize", sha: own }), true);
  assert.equal(
    await ownPush(checkout, own, { event: "synchronize", sha: own, before: person }),
    true,
  );
  assert.equal(
    await ownPush(checkout, own, { event: "synchronize", sha: own, before: legacy }),
    false,
  );
  assert.equal(
    await ownPush(checkout, legacy, { event: "synchronize", sha: legacy, before: person }),
    false,
  );
  assert.equal(await ownPush(checkout, own, { event: "synchronize", sha: person }), false);
  assert.equal(await ownPush(checkout, person, { event: "synchronize", sha: own }), true);
  assert.equal(await ownPush(checkout, own, { event: "synchronize", sha: "0".repeat(40) }), false);
  assert.equal(await ownPush(checkout, own, { event: "labeled", sha: own }), false);
  assert.equal(await ownPush(checkout, own, {}), false);
  assert.equal(await ownPush(checkout, person, { event: "synchronize" }), false);

  // A merge commit carrying only the fixer trailer does not count as an own push
  const tree = (await checkout.git("rev-parse", `${own}^{tree}`)).trim();
  const merge = (
    await checkout.git(
      "commit-tree",
      tree,
      "-p",
      person,
      "-p",
      legacy,
      "-m",
      "Merge\n\nAutoreview: fixer",
    )
  ).trim();
  assert.equal(
    await ownPush(checkout, merge, { event: "synchronize", sha: merge, before: person }),
    false,
  );

  // A conflict-resolution merge with matching parents counts only when before is its first parent
  const conflictMerge = (
    await checkout.git(
      "commit-tree",
      tree,
      "-p",
      person,
      "-p",
      legacy,
      "-m",
      `Merge\n\nAutoreview: fixer\nAutoreview-Conflict: ${person} ${legacy}`,
    )
  ).trim();
  assert.equal(
    await ownPush(checkout, conflictMerge, {
      event: "synchronize",
      sha: conflictMerge,
      before: person,
    }),
    true,
  );
  assert.equal(
    await ownPush(checkout, conflictMerge, {
      event: "synchronize",
      sha: conflictMerge,
      before: legacy,
    }),
    false,
  );

  // Replaying a conflict-merge trailer onto different parents or a single-parent commit is rejected
  const replayedMerge = (
    await checkout.git(
      "commit-tree",
      tree,
      "-p",
      person,
      "-p",
      own,
      "-m",
      `Merge\n\nAutoreview: fixer\nAutoreview-Conflict: ${person} ${legacy}`,
    )
  ).trim();
  assert.equal(
    await ownPush(checkout, replayedMerge, {
      event: "synchronize",
      sha: replayedMerge,
      before: person,
    }),
    false,
  );
  const cherryPicked = (
    await checkout.git(
      "commit-tree",
      tree,
      "-p",
      person,
      "-m",
      `Cherry-pick\n\nAutoreview: fixer\nAutoreview-Conflict: ${person} ${legacy}`,
    )
  ).trim();
  assert.equal(
    await ownPush(checkout, cherryPicked, {
      event: "synchronize",
      sha: cherryPicked,
      before: person,
    }),
    false,
  );
  const malformedConflict = (
    await checkout.git(
      "commit-tree",
      tree,
      "-p",
      person,
      "-m",
      "Malformed\n\nAutoreview: fixer\nAutoreview-Conflict: invalid",
    )
  ).trim();
  assert.equal(
    await ownPush(checkout, malformedConflict, {
      event: "synchronize",
      sha: malformedConflict,
      before: person,
    }),
    false,
  );

  // Shallow clones still expose the raw parent header
  const shallowDir = mkdtempSync(join(tmpdir(), "autoreview-shallow-"));
  execFileSync("git", ["clone", "--quiet", "--depth", "1", `file://${dir}`, shallowDir]);
  assert.equal(
    await ownPush(new Checkout(shallowDir), legacy, {
      event: "synchronize",
      sha: legacy,
      before: own,
    }),
    true,
  );
});

test("uncommitted changes list every path, both sides of a rename, and checks run in a folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "autoreview-git-"));
  execFileSync("git", ["init", "--quiet", dir]);
  mkdirSync(join(dir, "pkg"));
  writeFileSync(join(dir, "pkg", "old name.ts"), "x\n");
  writeFileSync(join(dir, "kept.ts"), "x\n");
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", [
    "-C",
    dir,
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@e",
    "commit",
    "-qm",
    "init",
  ]);

  // A staged rename, an edit, and an untracked file in a new folder
  const checkout = new Checkout(dir);
  await checkout.git("mv", "pkg/old name.ts", "pkg/new name.ts");
  writeFileSync(join(dir, "kept.ts"), "y\n");
  mkdirSync(join(dir, "fresh"));
  writeFileSync(join(dir, "fresh", "a.ts"), "x\n");
  assert.deepEqual((await checkout.changed()).sort(), [
    "fresh/a.ts",
    "kept.ts",
    "pkg/new name.ts",
    "pkg/old name.ts",
  ]);
  assert.equal(
    (await checkout.check("pwd", { cwd: "pkg" })).output.trim().split("/").at(-1),
    "pkg",
  );
});

test("isolating a checkout rebases GITHUB_WORKSPACE only when it names a replaced checkout", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "autoreview-git-"));
  const other = mkdtempSync(join(tmpdir(), "autoreview-other-"));
  execFileSync("git", ["init", "--quiet", dir]);
  writeFileSync(join(dir, "a.txt"), "one\n");
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", [
    "-C",
    dir,
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@e",
    "commit",
    "-qm",
    "init",
  ]);

  const checkout = new Checkout(dir);
  t.after(() => checkout.close());
  const head = await checkout.head();

  assert.equal(checkout.isolated, false);
  assert.equal(checkout.env({ GITHUB_WORKSPACE: dir }).GITHUB_WORKSPACE, dir);

  await checkout.isolate(head);
  const first = checkout.dir;
  assert.equal(checkout.isolated, true);
  assert.notEqual(first, dir);
  assert.equal(checkout.env({ GITHUB_WORKSPACE: dir }).GITHUB_WORKSPACE, first);
  assert.equal(checkout.env({ GITHUB_WORKSPACE: `${dir}/` }).GITHUB_WORKSPACE, first);
  assert.equal(checkout.env({ GITHUB_WORKSPACE: other }).GITHUB_WORKSPACE, other);
  assert.equal(checkout.env({ GITHUB_WORKSPACE: "" }).GITHUB_WORKSPACE, "");
  assert.equal(checkout.env({}).GITHUB_WORKSPACE, undefined);

  await checkout.isolate(head);
  const second = checkout.dir;
  assert.equal(checkout.isolated, true);
  assert.notEqual(second, first);
  assert.equal(checkout.env({ GITHUB_WORKSPACE: dir }).GITHUB_WORKSPACE, second);
  assert.equal(checkout.env({ GITHUB_WORKSPACE: first }).GITHUB_WORKSPACE, second);

  await checkout.close();
  assert.equal(checkout.isolated, false);
  assert.equal(checkout.env({ GITHUB_WORKSPACE: dir }).GITHUB_WORKSPACE, dir);
});

test("closing a checkout during in-flight isolation aborts seeding, removes its root, and keeps dir unchanged", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "autoreview-git-"));
  execFileSync("git", ["init", "--quiet", dir]);
  writeFileSync(join(dir, "a.txt"), "one\n");
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", [
    "-C",
    dir,
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@e",
    "commit",
    "-qm",
    "init",
  ]);

  let isolatedRoot = "";
  let seedSignal: AbortSignal | undefined;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let releaseSeed!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseSeed = resolve;
  });

  const checkout = new Checkout(dir, undefined, {
    seed: async (source, target, options) => {
      await seedCheckout(source, target, { head: options.head, extra: options.extra });
      isolatedRoot = dirname(target.dir);
      seedSignal = options.signal;
      markStarted();
      // Hold seeding open and resolve cleanly once released, simulating an abandoned seed
      // finishing after close() was called.
      await gate;
    },
  });
  t.after(() => {
    releaseSeed();
    return checkout.close();
  });
  const head = await checkout.head();

  const isolating = checkout.isolate(head);
  await started;
  assert.equal(existsSync(isolatedRoot), true);
  assert.equal(seedSignal?.aborted, false);
  assert.equal(checkout.dir, dir);
  assert.equal(checkout.isolated, false);

  let closed = false;
  const closing = checkout.close().then(() => {
    closed = true;
  });
  assert.equal(seedSignal?.aborted, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(closed, false);
  releaseSeed();

  await assert.rejects(isolating, /checkout closed/);
  await closing;
  assert.equal(existsSync(isolatedRoot), false);
  assert.equal(checkout.dir, dir);
  assert.equal(checkout.isolated, false);
  assert.equal(checkout.env({ GITHUB_WORKSPACE: dir }).GITHUB_WORKSPACE, dir);
});

test("cancelled checks wait for stop completion and reject promptly when stop fails", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "autoreview-git-check-"));
  const children: ReturnType<typeof spawnGroup>[] = [];
  t.after(() => {
    for (const child of children) {
      stopGroup(child);
    }
  });

  // Wait for stop() even when the child closes before stop() resolves.
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  let closed = false;
  const slowStop: Execution = {
    launch(command) {
      const child = spawnGroup(command.bin, command.args, { cwd: command.cwd, env: command.env });
      children.push(child);
      child.once("close", () => {
        closed = true;
      });
      return child;
    },
    async stop(child) {
      stopGroup(child);
      await stopGate;
    },
  };
  const firstAbort = new AbortController();
  let firstSettled = false;
  const first = new Checkout(dir, slowStop).check("sleep 30", { signal: firstAbort.signal }).then(
    () => {
      firstSettled = true;
    },
    (error) => {
      firstSettled = true;
      throw error;
    },
  );
  firstAbort.abort(new Error("cancelled"));
  for (let i = 0; i < 40 && !closed; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(closed, true);
  assert.equal(firstSettled, false);
  releaseStop();
  await assert.rejects(first, /cancelled/);

  // Reject promptly with the stop error even while the child holds stdio open.
  const failingStop: Execution = {
    launch(command) {
      const child = spawnGroup(command.bin, command.args, { cwd: command.cwd, env: command.env });
      children.push(child);
      return child;
    },
    async stop() {
      throw new Error("stop failed");
    },
  };
  const secondAbort = new AbortController();
  const started = Date.now();
  const second = new Checkout(dir, failingStop).check("sleep 30", { signal: secondAbort.signal });
  secondAbort.abort(new Error("cancelled"));
  await assert.rejects(second, /stop failed/);
  assert.ok(Date.now() - started < 2000, "check waited for stdio pipes after stop failed");
});

test("checkout detects merge conflicts, checks markers, aborts on discard, and commits merge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "autoreview-merge-"));
  execFileSync("git", ["init", "--quiet", "-b", "main", dir]);
  const checkout = new Checkout(dir);
  await checkout.git("config", "user.name", "Test");
  await checkout.git("config", "user.email", "test@example.com");

  // Common ancestor
  writeFileSync(join(dir, "shared.txt"), "line1\nline2\n");
  writeFileSync(join(dir, "clean.txt"), "base\n");
  await checkout.git("add", "-A");
  await checkout.git("commit", "--quiet", "-m", "Base");
  const ancestor = await checkout.head();

  // Feature branch modifies shared.txt
  await checkout.git("checkout", "--quiet", "-b", "feature");
  writeFileSync(join(dir, "shared.txt"), "feature1\nline2\n");
  await checkout.git("add", "-A");
  await checkout.git("commit", "--quiet", "-m", "Feature");
  const head = await checkout.head();

  // Main advances with a non-conflicting commit first, then a conflicting commit
  await checkout.git("checkout", "--quiet", "main");
  writeFileSync(join(dir, "clean.txt"), "main-clean\n");
  await checkout.git("add", "-A");
  await checkout.git("commit", "--quiet", "-m", "Clean main");
  const cleanBase = await checkout.head();
  writeFileSync(join(dir, "shared.txt"), "main1\nline2\n");
  await checkout.git("add", "-A");
  await checkout.git("commit", "--quiet", "-m", "Conflict main");
  const conflictBase = await checkout.head();

  await checkout.git("checkout", "--quiet", "--detach", head);
  assert.equal(await checkout.isAncestor(ancestor, head), true);
  assert.equal(await checkout.isAncestor(conflictBase, head), false);
  assert.deepEqual(await checkout.conflictingFiles(head, cleanBase), []);
  assert.deepEqual(await checkout.conflictingFiles(head, conflictBase), ["shared.txt"]);

  // A shallow checkout with both tips but no common ancestor reports an unavailable merge base
  const shallowDir = mkdtempSync(join(tmpdir(), "autoreview-merge-shallow-"));
  execFileSync("git", ["init", "--quiet", shallowDir]);
  const shallow = new Checkout(shallowDir);
  await shallow.git("fetch", "--quiet", "--depth", "1", `file://${dir}`, head, conflictBase);
  assert.equal(await shallow.hasCommit(head), true);
  assert.equal(await shallow.hasCommit(conflictBase), true);
  assert.equal(await shallow.mergeBase(head, conflictBase), undefined);
  assert.equal(await shallow.conflictingFiles(head, conflictBase), undefined);

  // Starting a conflicting merge exposes unmerged paths and conflict markers, and discard cleans up
  await checkout.startMerge(conflictBase);
  assert.equal(await checkout.merging(), true);
  assert.deepEqual(await checkout.unmerged(), ["shared.txt"]);
  assert.deepEqual(await checkout.conflictMarkerFiles(), ["shared.txt"]);
  await checkout.discard();
  assert.equal(await checkout.merging(), false);
  assert.equal(await checkout.dirty(), false);

  // Staging a file that still has conflict markers clears unmerged(), but marker checks still catch it
  await checkout.startMerge(conflictBase);
  await checkout.git("add", "shared.txt");
  assert.deepEqual(await checkout.unmerged(), []);
  assert.deepEqual(await checkout.conflictMarkerFiles(), ["shared.txt"]);
  assert.deepEqual(await checkout.conflictMarkerFiles({ staged: true }), ["shared.txt"]);
  await checkout.discard();

  // Removing markers without staging leaves the path unmerged, so commitAll refuses to commit
  await checkout.startMerge(conflictBase);
  writeFileSync(join(dir, "shared.txt"), "both1\nline2\n");
  assert.deepEqual(await checkout.unmerged(), ["shared.txt"]);
  assert.deepEqual(await checkout.conflictMarkerFiles(), []);
  await assert.rejects(checkout.commitAll("feature: Merge main"), /unmerged paths: shared\.txt/);

  // Explicitly staging the resolution lets commitAll create a two-parent merge commit with trailers
  await checkout.git("add", "shared.txt");
  assert.deepEqual(await checkout.unmerged(), []);
  assert.deepEqual(await checkout.conflictMarkerFiles({ staged: true }), []);
  const merged = await checkout.commitAll("feature: Merge main", {
    conflictMerge: [head, conflictBase],
  });
  assert.ok(merged);
  assert.equal(await checkout.merging(), false);
  assert.equal(await checkout.isOwn(merged), true);
  assert.deepEqual(await checkout.parents(merged), [head, conflictBase]);
  assert.deepEqual(await checkout.conflictMerge(merged), [head, conflictBase]);
  assert.equal(
    await ownPush(checkout, merged, { event: "synchronize", sha: merged, before: head }),
    true,
  );

  // Staging the original HEAD version of every conflict leaves an unchanged tree, which commitAll rejects
  await checkout.git("checkout", "--quiet", "main");
  writeFileSync(join(dir, "shared.txt"), "main2\nline2\n");
  await checkout.git("add", "shared.txt");
  await checkout.git("commit", "--quiet", "-m", "Second conflict on main");
  const secondConflictBase = await checkout.head();
  await checkout.git("checkout", "--quiet", "--detach", merged);
  await checkout.startMerge(secondConflictBase);
  await checkout.git("checkout", "--ours", "shared.txt");
  await checkout.git("add", "shared.txt");
  assert.equal(await checkout.dirty(), false);
  assert.equal(await checkout.commitAll("feature: Merge main without changes"), undefined);
  assert.equal(await checkout.head(), merged);
  await checkout.discard();
  assert.equal(await checkout.merging(), false);
});
