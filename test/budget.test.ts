import "./scratch.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readMarker } from "../src/markers.ts";
import { authorCommits, finding, fix, git, reply, setup, verdict } from "./harness.ts";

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
