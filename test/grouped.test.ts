/** Exercise grouped turns against a real origin, including interrupted publication. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentTimeoutError } from "../src/agent.ts";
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
