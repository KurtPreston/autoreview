/** Exercise push failures against a bare origin, including a server-side policy rejection. */
import "./scratch.ts";
import assert from "node:assert/strict";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AgentTimeoutError } from "../src/agent.ts";
import { Checkout } from "../src/git.ts";
import { status } from "../src/loop.ts";
import { readMarker } from "../src/markers.ts";
import { HostExecution } from "../src/processes.ts";
import { finding, fix, git, key, repository, setup, verdict } from "./harness.ts";

function rejectPushes(origin: string): string {
  const hook = join(origin, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\necho 'rejected: private-diagnostic' >&2\nexit 1\n", {
    mode: 0o755,
  });
  return hook;
}

for (const isolated of [false, true]) {
  const workspace = isolated ? "a replacement checkout" : "the original checkout";
  test(`a rejected middle fix in ${workspace} stays out of the next push`, async (t) => {
    if (isolated) {
      t.mock.method(HostExecution.prototype, "recoverAfterTimeout", async () => false);
    }
    let hook = "";
    const { origin, store, work, run } = setup({
      review: [
        {
          summary: "Three problems.",
          findings: [finding, { ...finding, line: 1 }, { ...finding, line: 3 }],
        },
      ],
      fix: [
        (dir) => {
          if (isolated) {
            throw new AgentTimeoutError("fixer timed out");
          }
          return fix("n * 3")(dir);
        },
        ...(isolated ? [() => ({ action: "defer" as const, body: "Needs input." })] : []),
        (dir) => {
          assert.equal(dir !== work, isolated);
          hook = rejectPushes(origin);
          writeFileSync(join(dir, "blocked"), "must not land");
          return { action: "fix", body: "Not published.", commit: "Rejected change" };
        },
        (dir) => {
          unlinkSync(hook);
          assert.equal(git(dir, "rev-parse", "HEAD"), git(origin, "rev-parse", "ferns"));
          assert.equal(git(dir, "status", "--porcelain"), "");
          return fix("n * 4")(dir);
        },
      ],
      verify: [verdict("resolved")],
    });

    const outcome = await run();
    const head = git(origin, "rev-parse", "ferns");
    const parent = git(origin, "rev-parse", "ferns^");
    assert.deepEqual(outcome.commits, isolated ? [head] : [parent, head]);
    assert.equal(git(origin, "rev-parse", `ferns~${outcome.commits.length}`), store.pr.headSha);
    assert.equal(git(origin, "ls-tree", "ferns", "blocked"), "");
    assert.deepEqual(store.threads.map(status), [
      isolated ? "deferred" : "resolved",
      "deferred",
      "resolved",
    ]);
    assert.match(store.threads[1].comments[1].body, /server rejected/);
    assert.doesNotMatch(JSON.stringify(store), /private-diagnostic|Not published/);
    assert.equal(readMarker(store.comments.at(-1)?.body ?? "")?.head, head);
    assert.ok(store.pr.labels.includes("needs-author"));
  });
}

test("a rejected middle fix cleans up files left untracked when .gitignore is restored", async () => {
  let hook = "";
  const { origin, store, run } = setup(
    {
      review: [
        {
          summary: "Three problems.",
          findings: [finding, { ...finding, line: 1 }, { ...finding, line: 3 }],
        },
      ],
      fix: [
        fix("n * 3"),
        (dir) => {
          hook = rejectPushes(origin);
          writeFileSync(join(dir, ".gitignore"), "build/\n");
          return { action: "fix", body: "Not published.", commit: "Ignore build output" };
        },
        (dir) => {
          unlinkSync(hook);
          assert.equal(existsSync(join(dir, "build")), false);
          assert.equal(git(dir, "rev-parse", "HEAD"), git(origin, "rev-parse", "ferns"));
          assert.equal(git(dir, "status", "--porcelain"), "");
          return fix("n * 4")(dir);
        },
      ],
      verify: [verdict("resolved")],
    },
    {
      config: {
        checks: ["if [ -f .gitignore ]; then mkdir -p build && printf artifact > build/out; fi"],
      },
    },
  );

  const outcome = await run();
  const head = git(origin, "rev-parse", "ferns");
  const parent = git(origin, "rev-parse", "ferns^");
  assert.deepEqual(outcome.commits, [parent, head]);
  assert.equal(git(origin, "ls-tree", "ferns", ".gitignore", "build"), "");
  assert.deepEqual(store.threads.map(status), ["resolved", "deferred", "resolved"]);
  assert.match(store.threads[1].comments[1].body, /server rejected/);
});

test("a rejected fix on an outside reviewer's thread defers to the author via notice", async () => {
  const { origin, store, run } = setup(
    { fix: [fix("n * 3")] },
    {
      seed: (store) => {
        store.pr.labels = ["autofix"];
        store.threads.push({
          id: "9",
          key,
          path: "a.ts",
          line: 2,
          side: "new",
          resolved: false,
          comments: [{ id: 90, author: "sam", body: "Should this clamp?", createdAt: "" }],
        });
      },
    },
  );
  rejectPushes(origin);

  const outcome = await run();
  assert.deepEqual(outcome.commits, []);
  assert.equal(outcome.deferred, 1);
  assert.equal(status(store.threads[0]), "deferred");
  const reply = store.threads[0].comments[1].body;
  assert.match(reply, /\*\*Autoreview\*\* · for the author\b/);
  assert.match(reply, /server rejected/);
  assert.doesNotMatch(reply, /@sam/);
  assert.equal(readMarker(reply)?.kind, "verdict");
  assert.equal(readMarker(reply)?.deferred, true);
  assert.ok(store.pr.labels.includes("needs-author"));
});

test("a rejected CI fix leaves the summary and author deferral on the published head", async () => {
  const { origin, store, work, run } = setup({ fix: [fix("n * 4")] });
  store.pr.labels = ["autofix"];
  store.failedChecks = { [store.pr.headSha]: [{ name: "Tests" }] };
  rejectPushes(origin);
  const outcome = await run();
  assert.deepEqual(outcome.commits, []);
  assert.equal(outcome.deferred, 1);
  assert.equal(git(work, "rev-parse", "HEAD"), store.pr.headSha);
  assert.match(store.comments[0].body, /server rejected/);
  assert.equal(readMarker(store.comments.at(-1)?.body ?? "")?.head, store.pr.headSha);
});

test("a server rejection after a branch rewind stops the run instead of deferring", async () => {
  const { origin, store, run } = setup({
    review: [{ summary: "Problem.", findings: [finding] }],
    fix: [fix("n * 3")],
  });
  const other = git(origin, "rev-parse", "main");
  git(origin, "update-ref", "refs/heads/ferns", other);
  rejectPushes(origin);
  const outcome = await run();
  assert.match(outcome.stopped ?? "", /ferns moved/);
  assert.equal(store.statuses?.[store.pr.headSha].state, "error");
  assert.equal(store.threads[0].comments.length, 1);
  assert.deepEqual(outcome.commits, []);
});

test("a transport failure is not a rejection and does not expose the remote URL", async () => {
  const { store, work, run } = setup({
    review: [{ summary: "Problem.", findings: [finding] }],
    fix: [fix("n * 3")],
  });
  git(work, "remote", "set-url", "origin", join(work, "private-diagnostic"));
  await assert.rejects(run(), /Git push failed without a rejection report/);
  assert.equal(store.statuses?.[store.pr.headSha].state, "error");
  assert.doesNotMatch(JSON.stringify(store), /private-diagnostic/);
});

test("publishes the validated commit SHA and restores HEAD before later fixes and verification", async (t) => {
  const originalCommitAll = Checkout.prototype.commitAll;
  let first = "";
  let rogue = "";
  const pushes = t.mock.method(Checkout.prototype, "push");
  t.mock.method(
    Checkout.prototype,
    "commitAll",
    async function (this: Checkout, ...args: Parameters<Checkout["commitAll"]>) {
      const sha = await originalCommitAll.apply(this, args);
      if (sha && !first) {
        first = sha;
        // Simulate a surviving process moving HEAD between validation and publication.
        writeFileSync(join(this.dir, "rogue.txt"), "must not be pushed\n");
        git(this.dir, "add", "rogue.txt");
        git(this.dir, "commit", "--quiet", "-m", "Rogue commit");
        rogue = git(this.dir, "rev-parse", "HEAD");
      }
      return sha;
    },
  );

  const { origin, store, work, run } = setup({
    review: [
      {
        summary: "Two problems.",
        findings: [finding, { ...finding, line: 1, body: "Document the limit." }],
      },
    ],
    fix: [
      fix("n * 3"),
      (dir) => {
        assert.equal(git(dir, "rev-parse", "HEAD"), first);
        assert.equal(existsSync(join(dir, "rogue.txt")), false);
        assert.equal(git(dir, "status", "--porcelain"), "");
        writeFileSync(join(dir, "README.md"), "Growth is tripled.\n");
        return { action: "fix", body: "Documented it.", commit: "Document the limit" };
      },
    ],
    verify: [
      (keys, task) => {
        assert.match(task, /\+  return n \* 3;/);
        assert.match(task, /\+Growth is tripled\./);
        assert.doesNotMatch(task, /rogue\.txt|must not be pushed/);
        return verdict("resolved")(keys);
      },
    ],
  });
  const startHead = store.pr.headSha;
  const outcome = await run();
  const second = git(origin, "rev-parse", "ferns");

  assert.ok(first);
  assert.notEqual(rogue, first);
  assert.notEqual(second, first);
  assert.deepEqual(outcome.commits, [first, second]);
  assert.equal(git(origin, "rev-parse", "ferns^"), first);
  assert.equal(git(origin, "rev-parse", "ferns~2"), startHead);
  assert.equal(git(origin, "ls-tree", "ferns", "rogue.txt"), "");
  assert.ok(!git(origin, "rev-list", "ferns").split("\n").includes(rogue));
  assert.equal(git(work, "rev-parse", "HEAD"), second);
  assert.deepEqual(store.threads.map(status), ["resolved", "resolved"]);
  assert.deepEqual(pushes.mock.calls[0].arguments, [
    "ferns",
    { commit: first, expected: startHead },
  ]);
  assert.deepEqual(pushes.mock.calls[1].arguments, ["ferns", { commit: second, expected: first }]);
});

test("Checkout.push honors an explicit commit across isolation and refuses non-fast-forward updates", async (t) => {
  const { work, origin } = repository();
  const checkout = new Checkout(work);
  t.after(() => checkout.close());
  const start = await checkout.head();
  const base = git(work, "rev-parse", "main");

  await checkout.isolate(start);
  writeFileSync(join(checkout.dir, "valid.txt"), "ok\n");
  const valid = await checkout.commitAll("Valid commit");
  assert.ok(valid);

  // Move HEAD in the isolated checkout to a non-descendant commit before pushing `valid`.
  git(checkout.dir, "checkout", "--quiet", "--detach", base);
  assert.equal(await checkout.push("ferns", { commit: valid, expected: start }), true);
  assert.equal(git(origin, "rev-parse", "ferns"), valid);

  // Pushing a commit that does not descend from `expected` is refused even when the lease matches.
  await assert.rejects(
    checkout.push("ferns", { commit: base, expected: valid }),
    /Refusing a non-fast-forward push/,
  );
  assert.equal(git(origin, "rev-parse", "ferns"), valid);
});
