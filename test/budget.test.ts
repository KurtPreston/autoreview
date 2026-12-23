import "./scratch.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { timeBudget } from "../src/budget.ts";
import { DEFAULTS } from "../src/config.ts";
import { Checkout } from "../src/git.ts";
import { deliberate } from "../src/loop.ts";
import { compose, readMarker } from "../src/markers.ts";
import { MemoryForge, type Store } from "../src/memory.ts";
import { HostExecution, type ExecutionCommand } from "../src/processes.ts";
import { authorCommits, finding, fix, git, reply, setup, verdict } from "./harness.ts";

test("both limits count from action entry; local runs default to unlimited", (t) => {
  assert.deepEqual(timeBudget({}), {});
  const inputs = { fixMinutes: "100", workMinutes: "110", startedAt: "1000" };
  t.mock.method(Date, "now", () => 1_000_000 + 100 * 60_000);
  const budget = timeBudget(inputs);
  assert.equal(budget.fixCutoff?.aborted, true);
  assert.equal(budget.workCutoff?.aborted, false);
  assert.ok(timeBudget({ ...inputs, startedAt: "400" }).workCutoff?.aborted);
  assert.throws(() => timeBudget({ fixMinutes: "10" }), /work-minutes/);
  for (const fixMinutes of ["0", "-1", "1.5", "110", "120", "bad"]) {
    assert.throws(() => timeBudget({ ...inputs, fixMinutes }), /fix-minutes/);
  }
});

test("a deadline during a check stops the command and discards only unpublished work", async (t) => {
  const deadline = new AbortController();
  const launch = HostExecution.prototype.launch;
  t.mock.method(
    HostExecution.prototype,
    "launch",
    function (this: HostExecution, command: ExecutionCommand) {
      const child = launch.call(this, command);
      child.once("spawn", () => deadline.abort());
      return child;
    },
  );
  const env = setup(
    {
      review: [{ summary: "Fix it.", findings: [finding] }],
      fix: [fix("n * 3")],
    },
    { config: { checks: ["sleep 20"] }, workSignal: deadline.signal },
  );
  const result = await env.run();
  assert.ok(result.paused);
  assert.deepEqual(result.commits, []);
  assert.equal(git(env.work, "status", "--porcelain"), "");
  assert.equal(env.store.threads[0].comments.length, 1);
  assert.equal(env.store.statuses?.[env.store.pr.headSha].state, "pending");
});

test("a verification deadline preserves the pushed fix but not a false review boundary", async () => {
  const deadline = new AbortController();
  const options = { workSignal: deadline.signal };
  const env = setup(
    {
      review: [{ summary: "Fix it.", findings: [finding] }],
      fix: [fix("n * 3")],
      verify: [
        () => {
          deadline.abort();
          throw deadline.signal.reason;
        },
        (keys, task) => {
          assert.match(task, /\+  return n \* 3/);
          return verdict("resolved")(keys);
        },
      ],
    },
    options,
  );
  const paused = await env.run();
  assert.ok(paused.paused);
  const marker = readMarker(env.store.comments.at(-1)?.body ?? "");
  assert.equal(marker?.reviewedHead, env.store.pr.headSha);
  assert.equal(marker?.head, git(env.origin, "rev-parse", "ferns"));
  assert.notEqual(marker.head, marker.reviewedHead);

  env.store.pr.headSha = paused.commits[0];
  options.workSignal = new AbortController().signal;
  assert.equal((await env.run()).resolved, 1);
  assert.equal(env.calls.fix, 1);
  assert.equal(env.calls.review, 1);
});

test("expiry during a failed-check retry leaves the original thread open", async () => {
  const deadline = new AbortController();
  const env = setup(
    {
      review: [{ summary: "Fix it.", findings: [finding] }],
      fix: [
        fix("n * 3"),
        () => {
          deadline.abort();
          throw deadline.signal.reason;
        },
      ],
    },
    { config: { checks: ["false"] }, workSignal: deadline.signal },
  );
  assert.ok((await env.run()).paused);
  assert.equal(env.calls.fix, 2);
  assert.equal(env.store.threads[0].comments.length, 1);
  assert.equal(git(env.work, "status", "--porcelain"), "");
});

test("a work deadline disposes a disposable checkout instead of cleaning it in place", async () => {
  const deadline = new AbortController();
  const { work, store } = setup({});
  let disposed = 0;
  const checkout = new Checkout(work, new HostExecution(), {
    dispose: async () => {
      disposed++;
    },
  });
  checkout.discard = async () => {
    throw new Error("EACCES: host clean should not run on a disposable checkout");
  };
  let fixCalls = 0;
  const result = await deliberate({
    number: 7,
    config: DEFAULTS,
    checkout,
    reviewer: new MemoryForge(store, "reviewer-bot"),
    fixer: new MemoryForge(store, "fixer-bot"),
    agents: {
      review: async () => ({
        summary: "Two problems.",
        findings: [finding, { ...finding, line: 1 }],
      }),
      fix: async () => {
        if (fixCalls++ === 0) {
          return fix("n * 3")(work);
        }
        deadline.abort();
        throw deadline.signal.reason;
      },
      verify: async () => {
        throw new Error("unexpected verify");
      },
    },
    usage: {},
    push: true,
    heavy: false,
    force: false,
    workSignal: deadline.signal,
    log: () => {},
  });
  assert.ok(result.paused);
  assert.equal(disposed, 1);
  assert.equal(result.commits.length, 1);
  assert.equal(readMarker(store.comments.at(-1)?.body ?? "")?.kind, "checkpoint");
  assert.equal(store.statuses?.[result.commits[0]].state, "pending");
});

test("the cutoff verifies the current fix and checkpoints the rest even in the last round", async () => {
  const cutoff = new AbortController();
  const options = { fixCutoff: cutoff.signal, config: { maxRounds: 1 } };
  const env = setup(
    {
      review: [{ summary: "Two problems.", findings: [finding, { ...finding, line: 1 }] }],
      fix: [
        (dir) => {
          cutoff.abort();
          return fix("n * 3")(dir);
        },
        reply,
      ],
      verify: [verdict("resolved"), verdict("resolved")],
    },
    options,
  );

  // The first answer was published and verified. The second is still the fixer's turn.
  const paused = await env.run();
  const head = git(env.origin, "rev-parse", "ferns");
  assert.deepEqual(paused.commits, [head]);
  assert.match(paused.paused ?? "", /thread 2 of 2/);
  assert.equal(env.store.statuses?.[head].state, "pending");
  assert.equal(env.store.threads[0].resolved, true);
  assert.equal(env.store.threads[1].comments.length, 1);
  assert.ok(!env.store.pr.labels.includes("needs-author"));
  const marker = readMarker(env.store.comments.at(-1)?.body ?? "");
  assert.equal(marker?.kind, "checkpoint");
  assert.equal(marker.handoff, undefined);
  assert.equal(marker.reviewedHead, head);

  // Resume on the pushed head, without repeating the review or the first answer.
  env.store.pr.headSha = head;
  options.fixCutoff = new AbortController().signal;
  const done = await env.run();
  assert.equal(done.resolved, 2);
  assert.deepEqual(env.calls, { review: 1, fix: 2, verify: 2 });
  assert.equal(env.store.statuses?.[head].state, "success");
  assert.equal(readMarker(env.store.comments.at(-1)?.body ?? "")?.kind, "summary");
});

test("a last-round resume answers outside comments and holds partial verification", async () => {
  const cutoff = new AbortController();
  const options = {
    fixCutoff: cutoff.signal,
    config: { maxRounds: 1 },
    seed(store: Store) {
      store.threads.push({
        id: "90",
        key: "README.md:+1",
        path: "README.md",
        line: 1,
        side: "new",
        resolved: false,
        comments: [
          {
            id: 90,
            author: "reviewer-bot",
            body: compose("x", "Clarify README.", { role: "reviewer", kind: "finding" }),
            createdAt: "",
          },
          {
            id: 91,
            author: "fixer-bot",
            body: compose("x", "Your call.", { role: "fixer", kind: "answer", deferred: true }),
            createdAt: "",
          },
        ],
      });
    },
  };
  const env = setup(
    {
      review: [{ summary: "Two problems.", findings: [finding, { ...finding, line: 1 }] }],
      fix: [
        (dir) => {
          cutoff.abort();
          return fix("n\n    + 1")(dir);
        },
        reply,
        reply,
        reply,
      ],
      verify: [
        (keys) => ({
          ...verdict("follow-up")(keys),
          findings: [{ ...finding, line: 3, severity: "minor", body: "Next-round finding." }],
        }),
        (keys) => {
          assert.deepEqual(keys, ["README.md:+1", "a.ts:+1", "README.md:+2"]);
          return verdict("resolved")(keys);
        },
      ],
    },
    options,
  );
  env.store.liveDiff = async () => git(env.origin, "diff", "main...ferns");

  const paused = await env.run();
  const marker = readMarker(env.store.comments.at(-1)?.body ?? "");
  assert.equal(marker?.kind, "checkpoint");
  assert.equal(marker.nextRound?.length, 2);

  // While paused, a person replies to a deferred thread and another bot opens a new thread.
  env.store.threads[0].comments.push({
    id: 92,
    author: "kurt",
    body: "Please update it.",
    createdAt: "",
  });
  env.store.threads.push({
    id: "93",
    key: "README.md:+2",
    path: "README.md",
    line: 2,
    side: "new",
    resolved: false,
    comments: [
      { id: 93, author: "lint-bot[bot]", bot: true, body: "Trailing space.", createdAt: "" },
    ],
  });

  env.store.pr.headSha = paused.commits[0];
  options.fixCutoff = new AbortController().signal;
  const done = await env.run();
  assert.equal(done.resolved, 3);
  assert.equal(done.deferred, 2);
  assert.deepEqual(env.calls, { review: 1, fix: 4, verify: 2 });
});

test("an outside reply on a partial-verification thread is answered on resume", async () => {
  const cutoff = new AbortController();
  const options = { fixCutoff: cutoff.signal, config: { maxRounds: 1 } };
  const env = setup(
    {
      review: [{ summary: "Two problems.", findings: [finding, { ...finding, line: 1 }] }],
      fix: [
        (dir) => {
          cutoff.abort();
          return fix("n\n    + 1")(dir);
        },
        reply,
        reply,
      ],
      verify: [
        (keys) => ({
          ...verdict("resolved")(keys),
          findings: [{ ...finding, line: 3, severity: "minor", body: "Next-round finding." }],
        }),
        (keys) => {
          assert.deepEqual(keys, ["a.ts:+1", "a.ts:+3"]);
          return verdict("resolved")(keys);
        },
      ],
    },
    options,
  );
  env.store.liveDiff = async () => git(env.origin, "diff", "main...ferns");

  const paused = await env.run();
  const partialFinding = env.store.threads.find((thread) => thread.key === "a.ts:+3");
  assert.ok(partialFinding);
  partialFinding.comments.push({
    id: 99,
    author: "kurt",
    body: "Please fix this too.",
    createdAt: "",
  });

  env.store.pr.headSha = paused.commits[0];
  options.fixCutoff = new AbortController().signal;
  const done = await env.run();
  assert.equal(done.resolved, 3);
  assert.equal(done.deferred, 0);
  assert.deepEqual(env.calls, { review: 1, fix: 3, verify: 2 });
});

test("a checkpoint does not hide later author changes or pause a finished review", async () => {
  const options = { fixCutoff: AbortSignal.abort() };
  const cutoff = new AbortController();
  const env = setup(
    {
      review: [{ summary: "One problem.", findings: [finding] }],
      fix: [
        () => {
          cutoff.abort();
          return reply();
        },
      ],
      verify: [verdict("resolved")],
    },
    options,
  );
  assert.ok((await env.run()).paused);
  authorCommits(env, "n * 4");
  options.fixCutoff = cutoff.signal;
  assert.equal((await env.run()).resolved, 1);
  assert.match(env.reviews[1], /\+  return n \* 4/);
});

test("a pending CI repair resumes even if CI passed while paused", async () => {
  const env = setup(
    {},
    {
      fixCutoff: AbortSignal.abort(),
      seed(store) {
        store.pr.labels = ["autofix"];
        store.failedChecks = { [store.pr.headSha]: [{ name: "Checks" }] };
      },
    },
  );
  assert.match((await env.run()).paused ?? "", /failing CI/);
  assert.equal(env.store.comments.length, 1);
  assert.equal(readMarker(env.store.comments[0].body)?.kind, "checkpoint");
  env.store.failedChecks = {};
  await env.run();
  assert.equal(readMarker(env.store.comments.at(-1)?.body ?? "")?.kind, "summary");
  assert.ok((await env.run()).skipped);
});

test("consecutive CI pauses at the round cap preserve the cap and defer unsettled threads", async () => {
  const cutoff = new AbortController();
  const options = {
    fixCutoff: cutoff.signal,
    config: { maxRounds: 1 },
    seed(store: Store) {
      store.failedChecks = { [store.pr.headSha]: [{ name: "Checks" }] };
    },
  };
  const env = setup(
    {
      review: [{ summary: "One problem.", findings: [finding] }],
      fix: [reply],
      verify: [
        (keys) => {
          cutoff.abort();
          return verdict("follow-up")(keys);
        },
      ],
    },
    options,
  );

  // Run 1 finishes the last round with an unsettled follow-up, defers it at the cap, and pauses at CI.
  const first = await env.run();
  assert.match(first.paused ?? "", /failing CI/);
  assert.equal(readMarker(env.store.comments.at(-1)?.body ?? "")?.round, undefined);
  assert.equal(readMarker(env.store.comments.at(-1)?.body ?? "")?.handoff, undefined);
  assert.equal(env.store.statuses?.[env.store.pr.headSha].state, "pending");
  assert.match(env.store.threads[0].comments.at(-1)?.body ?? "", /Still unsettled after 1 rounds/);

  // Run 2 skips the round loop and pauses at CI again without reopening the deferred thread.
  const second = await env.run();
  assert.match(second.paused ?? "", /failing CI/);
  assert.equal(readMarker(env.store.comments.at(-1)?.body ?? "")?.round, undefined);

  // Run 3 finishes and summarizes instead of granting the follow-up another round.
  env.store.failedChecks = {};
  options.fixCutoff = new AbortController().signal;
  const done = await env.run();
  assert.equal(done.resolved, 0);
  assert.equal(done.deferred, 1);
  assert.equal(env.store.statuses?.[env.store.pr.headSha].state, "failure");
  assert.deepEqual(env.calls, { review: 1, fix: 1, verify: 1 });
  assert.match(env.store.threads[0].comments.at(-1)?.body ?? "", /Still unsettled after 1 rounds/);
  assert.equal(readMarker(env.store.comments.at(-1)?.body ?? "")?.kind, "summary");
});

test("a new outside thread submitted between consecutive CI pauses at the round cap gets answered", async () => {
  let cutoff = new AbortController();
  const options = {
    fixCutoff: cutoff.signal,
    config: { maxRounds: 1 },
    seed(store: Store) {
      store.failedChecks = { [store.pr.headSha]: [{ name: "Checks" }] };
    },
  };
  const env = setup(
    {
      review: [{ summary: "One problem.", findings: [finding] }],
      fix: [reply, reply],
      verify: [
        (keys) => {
          cutoff.abort();
          return verdict("follow-up")(keys);
        },
        (keys) => {
          assert.deepEqual(keys, ["README.md:+1"]);
          cutoff.abort();
          return verdict("resolved")(keys);
        },
      ],
    },
    options,
  );

  // Run 1 finishes the final round with an unsettled follow-up and pauses at CI.
  const first = await env.run();
  assert.match(first.paused ?? "", /failing CI/);

  // Before Run 2, another bot submits a new thread on the same head.
  env.store.threads.push({
    id: "90",
    key: "README.md:+1",
    path: "README.md",
    line: 1,
    side: "new",
    resolved: false,
    comments: [
      { id: 90, author: "lint-bot[bot]", bot: true, body: "Trailing space.", createdAt: "" },
    ],
  });

  // Run 2 answers and resolves only the new thread, then pauses at CI again.
  cutoff = new AbortController();
  options.fixCutoff = cutoff.signal;
  const second = await env.run();
  assert.match(second.paused ?? "", /failing CI/);
  assert.equal(env.store.threads[1].resolved, true);

  // Run 3 summarizes: the new thread resolved while the capped follow-up stayed deferred.
  env.store.failedChecks = {};
  options.fixCutoff = new AbortController().signal;
  const done = await env.run();
  assert.equal(done.resolved, 1);
  assert.equal(done.deferred, 1);
  assert.deepEqual(env.calls, { review: 1, fix: 2, verify: 2 });
  assert.match(env.store.threads[0].comments.at(-1)?.body ?? "", /Still unsettled after 1 rounds/);
  assert.equal(readMarker(env.store.comments.at(-1)?.body ?? "")?.kind, "summary");
});

test("setup crossing the fix cutoff still verifies previously published answers before checkpointing", async () => {
  const work = new AbortController();
  let cutoff = new AbortController();
  let starts = 0;
  let prepare = false;
  const options = {
    workSignal: work.signal,
    fixCutoff: cutoff.signal,
    prepareEnvironment: async () => {
      starts++;
      if (prepare) {
        cutoff.abort();
      }
    },
  };
  const env = setup(
    {
      review: [{ summary: "Two problems.", findings: [finding, { ...finding, line: 1 }] }],
      fix: [
        fix("n\n    + 1"),
        () => {
          work.abort(new Error("work deadline"));
          throw work.signal.reason;
        },
        reply,
        reply,
      ],
      verify: [
        (keys) => {
          assert.deepEqual(keys, ["a.ts:+2"]);
          return {
            ...verdict("resolved")(keys),
            findings: [{ ...finding, line: 3, severity: "minor", body: "Next-round finding." }],
          };
        },
        (keys) => {
          assert.deepEqual(keys, ["a.ts:+1"]);
          return verdict("resolved")(keys);
        },
        (keys) => {
          assert.deepEqual(keys, ["a.ts:+3"]);
          return verdict("resolved")(keys);
        },
      ],
    },
    options,
  );
  env.store.liveDiff = async () => git(env.origin, "diff", "main...ferns");

  // Run 1 publishes the first fix, then hits the work deadline on the second thread.
  const first = await env.run();
  const head = first.commits[0];
  assert.ok(first.paused);
  assert.equal(env.calls.verify, 0);

  // Run 2 starts lazy setup before the remaining thread; setup crosses the fix cutoff,
  // so the fixer call is skipped while verification still checks the published answer.
  env.store.pr.headSha = head;
  starts = 0;
  prepare = true;
  cutoff = new AbortController();
  options.workSignal = new AbortController().signal;
  options.fixCutoff = cutoff.signal;
  const second = await env.run();
  assert.equal(starts, 1);
  assert.match(second.paused ?? "", /Round 1: thread 1 of 1 still needs an answer/);
  assert.deepEqual(env.calls, { review: 1, fix: 2, verify: 1 });
  assert.equal(env.store.threads[0].resolved, true);
  const marker = readMarker(env.store.comments.at(-1)?.body ?? "");
  assert.equal(marker?.kind, "checkpoint");
  assert.equal(marker.reviewedHead, head);
  assert.equal(marker.round, 1);
  assert.equal(marker.nextRound?.length, 1);

  // Run 3 answers the remaining round-1 thread, then handles the held round-2 finding.
  prepare = false;
  options.fixCutoff = new AbortController().signal;
  const done = await env.run();
  assert.equal(done.resolved, 3);
  assert.equal(done.deferred, 0);
  assert.deepEqual(env.calls, { review: 1, fix: 4, verify: 3 });
});

test("setup crossing the fix cutoff pauses a CI repair cleanly", async () => {
  const cutoff = new AbortController();
  let starts = 0;
  const env = setup(
    { fix: [reply] },
    {
      fixCutoff: cutoff.signal,
      prepareEnvironment: async () => {
        starts++;
        cutoff.abort();
      },
      seed(store) {
        store.pr.labels = ["autofix"];
        store.failedChecks = { [store.pr.headSha]: [{ name: "Checks" }] };
      },
    },
  );
  const paused = await env.run();
  assert.equal(starts, 1);
  assert.equal(env.calls.fix, 0);
  assert.match(paused.paused ?? "", /failing CI/);
  assert.equal(readMarker(env.store.comments.at(-1)?.body ?? "")?.kind, "checkpoint");
});
