/** Exercise grouped turns against a real origin, including interrupted publication. */
import assert from "node:assert/strict";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AgentTimeoutError } from "../src/agent.ts";
import { FolderConfigs } from "../src/folders.ts";
import { Checkout } from "../src/git.ts";
import { status } from "../src/loop.ts";
import { MemoryForge } from "../src/memory.ts";
import { validateTurn } from "../src/schemas.ts";
import { finding, fix, git, reply, setup, verdict } from "./harness.ts";

const review = {
  summary: "Check the limit.",
  findings: [
    finding,
    { ...finding, line: 1, body: "Document it." },
    { ...finding, line: 3, body: "Clamp the result." },
  ],
};

test("a grouped timeout retries one key then restores free choice", async () => {
  const { run, agents, calls } = setup({
    review: [review],
    fix: [
      () => {
        throw new AgentTimeoutError("timeout");
      },
      fix("n * 3"),
      reply,
      reply,
    ],
    verify: [verdict("resolved")],
  });
  const original = agents.fix;
  agents.fix = async (task, deny, scope) => {
    if (calls.fix === 1) {
      assert.deepEqual(scope?.keys, ["T1"]);
      assert.match(task, /Clamp the result/);
    } else if (calls.fix === 2) {
      assert.deepEqual(scope?.keys, ["T2", "T3"]);
    }
    return original(task, deny, scope);
  };
  const result = await run();
  assert.equal(result.resolved, 3);
  assert.equal(result.commits.length, 1);
});

test("the admission cutoff pauses instead of starting a timeout retry", async () => {
  const cutoff = new AbortController();
  const { run, calls } = setup(
    {
      review: [review],
      fix: [
        () => {
          cutoff.abort();
          throw new AgentTimeoutError("timeout");
        },
      ],
    },
    { fixCutoff: cutoff.signal },
  );
  const result = await run();
  assert.ok(result.paused);
  assert.equal(calls.fix, 1);
  assert.equal(result.deferred, 0);
});

function grouped(dir: string) {
  return validateTurn(
    {
      ...fix("Math.min(n * 2, 100)")(dir),
      key: "T3",
      related: [{ key: "T1", action: "fix", body: "Shared limit." }],
    },
    { keys: ["T1", "T2", "T3"] },
  );
}

test("the fixer sees all findings and chooses nonadjacent fixes before the remaining reply", async () => {
  const { store, origin, run } = setup({
    review: [review],
    fix: [
      (dir, task) => {
        for (const item of review.findings) {
          assert.ok(task.includes(item.body));
        }
        return grouped(dir);
      },
      (_, task) => {
        assert.match(task, /Document it\./);
        assert.doesNotMatch(task, /Clamp the result/);
        const head = git(origin, "rev-parse", "ferns").slice(0, 7);
        for (const index of [0, 2]) {
          assert.ok(store.threads[index].comments[1].body.includes(`fixed in ${head}`));
        }
        return reply();
      },
    ],
    verify: [verdict("resolved")],
  });
  const result = await run();
  assert.equal(result.commits.length, 1);
  assert.equal(result.resolved, 3);
});

test("failed checks discard a shared change and defer only its fixes", async () => {
  const { run, store } = setup(
    {
      review: [review],
      fix: [grouped, grouped, reply],
      verify: [verdict("resolved")],
    },
    { config: { checks: ["false"] } },
  );
  const result = await run();
  assert.equal(result.deferred, 2);
  assert.equal(result.resolved, 1);
  assert.deepEqual(result.commits, []);
  assert.ok(store.threads[1].resolved);
});

test("a stale finding invalidates the whole edit without losing other work", async () => {
  const { run, store } = setup({
    review: [review],
    fix: [
      (dir) => {
        store.threads[2].resolved = true;
        return grouped(dir);
      },
      (dir, task) => {
        assert.doesNotMatch(task, /Clamp the result/);
        assert.equal(git(dir, "status", "--porcelain"), "");
        return reply();
      },
      reply,
    ],
    verify: [verdict("resolved")],
  });
  assert.deepEqual((await run()).commits, []);
  assert.equal(store.threads[2].comments.length, 1);
});

test("a stopped shared push recovers only unposted fixes and reconsiders non-fix answers", async (t) => {
  const original = MemoryForge.prototype.reply;
  let replies = 0;
  t.mock.method(
    MemoryForge.prototype,
    "reply",
    async function (this: MemoryForge, ...args: Parameters<MemoryForge["reply"]>) {
      if (++replies === 2) {
        throw new Error("interrupted");
      }
      return original.apply(this, args);
    },
  );
  const { store, origin, run, calls } = setup({
    review: [review],
    fix: [
      (dir) => {
        const turn = grouped(dir);
        turn.related?.push({ ...reply(), key: "T2" });
        return turn;
      },
      (_, task) => {
        assert.match(task, /Document it\./);
        assert.doesNotMatch(task, /Clamp the result/);
        return reply();
      },
    ],
    verify: [verdict("resolved")],
  });
  await assert.rejects(run(), /interrupted/);
  store.pr.headSha = git(origin, "rev-parse", "ferns");
  const resumed = await run();
  assert.equal(resumed.resolved, 3);
  assert.equal(calls.fix, 2);
  assert.deepEqual(
    store.threads.map((t) => t.comments.length),
    [3, 3, 3],
  );
});

test("refresh keeps clarified threads pending and updates line positions after pushes", async (t) => {
  const originalPush = Checkout.prototype.push;
  let shifted = false;
  const { run, store, agents, calls } = setup(
    {
      review: [
        {
          summary: "Two findings.",
          findings: [finding, { ...finding, line: 1, body: "Document it." }],
        },
      ],
      fix: [
        (dir) => {
          // A person clarifies the selected thread before it can be published.
          store.threads[0].comments.push({
            id: 901,
            author: "sam",
            body: "Use BigInt instead.",
            createdAt: "",
          });
          return validateTurn({ ...fix("n * 3")(dir), key: "T1" }, { keys: ["T1", "T2"] });
        },
        (dir, task) => {
          assert.equal(git(dir, "status", "--porcelain"), "");
          assert.match(task, /Use BigInt instead\./);
          // A person clarifies the unselected thread while T1 is answered.
          store.threads[1].comments.push({
            id: 902,
            author: "sam",
            body: "Prefer JSDoc.",
            createdAt: "",
          });
          return validateTurn({ ...fix("n * 4")(dir), key: "T1" }, { keys: ["T1", "T2"] });
        },
        (_, task) => {
          assert.match(task, /### T2 on `a\.ts` line 3/);
          assert.match(task, /Prefer JSDoc\./);
          return validateTurn({ ...reply(), key: "T2" }, { keys: ["T2"] });
        },
      ],
      verify: [verdict("resolved")],
    },
    { config: { maxRounds: 1 } },
  );
  t.mock.method(
    Checkout.prototype,
    "push",
    async function (this: Checkout, ...args: Parameters<Checkout["push"]>) {
      const ok = await originalPush.apply(this, args);
      if (ok && !shifted) {
        shifted = true;
        store.threads[1].line = 3;
      }
      return ok;
    },
  );
  const originalFix = agents.fix;
  agents.fix = async (task, deny, scope) => {
    if (calls.fix === 2) {
      assert.deepEqual(scope?.keys, ["T2"]);
    }
    return originalFix(task, deny, scope);
  };

  const result = await run();
  assert.equal(result.resolved, 2);
  assert.equal(result.deferred, 0);
  assert.equal(result.commits.length, 1);
});

test("a rejected mixed turn defers only its fixes and leaves non-fix answers pending", async () => {
  const hookPath = (origin: string) => join(origin, "hooks", "pre-receive");
  const { origin, store, run, agents, calls } = setup({
    review: [review],
    fix: [
      (dir) => {
        writeFileSync(hookPath(origin), "#!/bin/sh\necho 'rejected' >&2\nexit 1\n", {
          mode: 0o755,
        });
        return validateTurn(
          {
            ...fix("n * 3")(dir),
            key: "T1",
            related: [
              { key: "T2", action: "reply", body: "Covered by T1." },
              { key: "T3", action: "defer", body: "Author call." },
            ],
          },
          { keys: ["T1", "T2", "T3"] },
        );
      },
      (dir) => {
        unlinkSync(hookPath(origin));
        assert.equal(git(dir, "rev-parse", "HEAD"), store.pr.headSha);
        assert.equal(git(dir, "status", "--porcelain"), "");
        assert.match(store.threads[0].comments[1].body, /server rejected/);
        assert.equal(store.threads[1].comments.length, 1);
        assert.equal(store.threads[2].comments.length, 1);
        return validateTurn(
          {
            ...fix("n * 4")(dir),
            key: "T2",
            related: [{ key: "T3", action: "reply", body: "Clamped now." }],
          },
          { keys: ["T2", "T3"] },
        );
      },
    ],
    verify: [verdict("resolved")],
  });
  const originalFix = agents.fix;
  agents.fix = async (task, deny, scope) => {
    if (calls.fix === 1) {
      assert.deepEqual(scope?.keys, ["T2", "T3"]);
    }
    return originalFix(task, deny, scope);
  };

  const result = await run();
  assert.equal(result.deferred, 1);
  assert.equal(result.resolved, 2);
  assert.equal(result.commits.length, 1);
  assert.deepEqual(store.threads.map(status), ["deferred", "resolved", "resolved"]);
});

test("failed checks defer the retry's fixes when fix membership changes", async () => {
  const { run, store, agents, calls } = setup(
    {
      review: [review],
      fix: [
        (dir) =>
          validateTurn(
            {
              ...fix("n * 3")(dir),
              key: "T1",
              related: [{ key: "T2", action: "reply", body: "No edit needed." }],
            },
            { keys: ["T1", "T2", "T3"] },
          ),
        (dir) =>
          validateTurn(
            {
              ...fix("n * 4")(dir),
              key: "T2",
              related: [{ key: "T1", action: "reply", body: "Actually T1 needs no edit." }],
            },
            { keys: ["T1", "T2"], requireAll: true },
          ),
        () =>
          validateTurn(
            {
              ...reply(),
              key: "T1",
              related: [{ key: "T3", action: "reply", body: "Safe." }],
            },
            { keys: ["T1", "T3"] },
          ),
      ],
      verify: [verdict("resolved")],
    },
    { config: { checks: ["false"] } },
  );
  const originalFix = agents.fix;
  agents.fix = async (task, deny, scope) => {
    if (calls.fix === 2) {
      assert.deepEqual(scope?.keys, ["T1", "T3"]);
    }
    return originalFix(task, deny, scope);
  };

  const result = await run();
  assert.equal(result.deferred, 1);
  assert.equal(result.resolved, 2);
  assert.deepEqual(result.commits, []);
  assert.deepEqual(store.threads.map(status), ["resolved", "deferred", "resolved"]);
  assert.match(store.threads[1].comments[1].body, /couldn't make a fix that passes the checks/);
});

test("a primary thread closed by the author during publication is settled without a reply", async (t) => {
  const originalPush = Checkout.prototype.push;
  let closed = false;
  const { run, store } = setup({
    review: [
      {
        summary: "Two findings.",
        findings: [finding, { ...finding, line: 1, body: "Document it." }],
      },
    ],
    fix: [
      (dir) =>
        validateTurn(
          {
            ...fix("n * 3")(dir),
            key: "T1",
            related: [{ key: "T2", action: "reply", body: "Documented." }],
          },
          { keys: ["T1", "T2"] },
        ),
    ],
    verify: [verdict("resolved")],
  });
  t.mock.method(
    Checkout.prototype,
    "push",
    async function (this: Checkout, ...args: Parameters<Checkout["push"]>) {
      const ok = await originalPush.apply(this, args);
      if (ok && !closed) {
        closed = true;
        store.threads[0].comments.push({
          id: 999,
          author: "kurt",
          body: "Works as intended",
          createdAt: "",
        });
      }
      return ok;
    },
  );

  const result = await run();
  assert.equal(result.resolved, 2);
  assert.equal(store.threads[0].resolved, true);
  assert.equal(store.threads[0].comments.length, 2);
  assert.equal(store.threads[0].comments.at(-1)?.body, "Works as intended");
  assert.equal(store.threads[1].comments.length, 3);
});

test("fixPrompt resolves folder checks once per turn while scoping each thread to its path", async (t) => {
  const forSpy = t.mock.method(FolderConfigs.prototype, "for");
  let promptCalls = 0;
  const { work, store, run } = setup({
    review: [
      {
        summary: "Three folder findings.",
        findings: [
          { ...finding, path: "pkg/foo/b.ts", line: 1, body: "First foo issue." },
          { ...finding, path: "pkg/foo/b.ts", line: 2, body: "Second foo issue." },
          { ...finding, path: "other/c.ts", line: 1, body: "Other issue." },
        ],
      },
    ],
    fix: [
      (_, task) => {
        promptCalls = forSpy.mock.callCount();
        const sections = task.split("### T").slice(1);
        assert.equal(sections.length, 3);
        for (const section of sections.slice(0, 2)) {
          assert.match(section, /`pkg-check` \(in `pkg`\), `foo-check` \(in `pkg\/foo`\)/);
          assert.doesNotMatch(section, /other-check/);
        }
        assert.match(sections[2], /`other-check` \(in `other`\)/);
        assert.doesNotMatch(sections[2], /pkg-check|foo-check/);
        return validateTurn(
          {
            ...reply(),
            key: "T1",
            related: [
              { key: "T2", action: "reply", body: "Ok." },
              { key: "T3", action: "reply", body: "Ok." },
            ],
          },
          { keys: ["T1", "T2", "T3"] },
        );
      },
    ],
    verify: [verdict("resolved")],
  });

  git(work, "checkout", "--quiet", "ferns");
  for (const [path, content] of Object.entries({
    "pkg/.autoreview.json": '{"checks":["pkg-check"]}',
    "pkg/foo/.autoreview.json": '{"checks":["foo-check"]}',
    "pkg/foo/b.ts": "export const b = 1;\nexport const d = 2;\n",
    "other/.autoreview.json": '{"checks":["other-check"]}',
    "other/c.ts": "export const c = 1;\n",
  })) {
    mkdirSync(join(work, path, ".."), { recursive: true });
    writeFileSync(join(work, path), content);
  }
  git(work, "add", "-A");
  git(work, "commit", "--quiet", "-m", "Add nested packages");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  git(work, "checkout", "--quiet", "--detach");
  store.pr.headSha = git(work, "rev-parse", "HEAD");
  store.diff = git(work, "diff", "main...HEAD");

  const callsBeforeFix = forSpy.mock.callCount();
  const result = await run();
  assert.equal(result.resolved, 3);
  // Review runs folders.for once for changed files; fixPrompt should run it once for all 3 threads.
  assert.equal(promptCalls - callsBeforeFix, 2);
});
