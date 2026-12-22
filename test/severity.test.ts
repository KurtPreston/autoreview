import "./scratch.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readMarker } from "../src/markers.ts";
import { finding, fix, git, reply, setup, verdict } from "./harness.ts";

test("new findings step up from nit to minor to major, even across a pause", async () => {
  const cutoff = new AbortController();
  const options = { fixCutoff: cutoff.signal };
  const env = setup(
    {
      review: [{ summary: "One correction.", findings: [{ ...finding, severity: "nit" }] }],
      fix: [
        fix("n\n    * 2\n    + 1"),
        fix("n\n    * 2\n    + 2\n    + 3\n    + 4\n    + 5"),
        reply,
        reply,
      ],
      verify: [
        (keys) => {
          cutoff.abort();
          return {
            ...verdict("resolved")(keys),
            findings: [
              { ...finding, line: 3, severity: "minor", body: "Round two fix." },
              { ...finding, line: 4, severity: "nit", body: "Small correction." },
            ],
          };
        },
        (keys) => ({
          ...verdict("resolved")(keys),
          findings: [
            { ...finding, line: 4, severity: "minor", body: "Small cleanup." },
            { ...finding, line: 5, severity: "nit", body: "Another correction." },
            { ...finding, line: 6, severity: "major" },
            { ...finding, line: 7, severity: "blocker" },
          ],
        }),
        verdict("resolved"),
      ],
    },
    options,
  );
  env.store.liveDiff = async () => git(env.origin, "diff", "main...ferns");

  // The first verification leaves a note and one minor thread for round two.
  const paused = await env.run();
  const checkpoint = env.store.comments.at(-1)?.body ?? "";
  assert.equal(readMarker(checkpoint)?.round, 2);
  assert.match(checkpoint, /Nonblocking review notes:[\s\S]*Small correction/);
  assert.deepEqual(
    env.store.threads.map((thread) => thread.line),
    [2, 3],
  );

  // A new job must not reset the threshold and turn the minor note into a fifth fix.
  env.store.pr.headSha = paused.commits[0];
  options.fixCutoff = new AbortController().signal;
  const done = await env.run();
  assert.equal(done.resolved, 4);
  assert.equal(done.deferred, 0);
  assert.equal(env.calls.fix, 4);
  assert.deepEqual(
    env.store.threads.map((thread) => thread.line),
    [2, 3, 6, 7],
  );
  assert.match(env.store.comments.at(-1)?.body ?? "", /Small cleanup[\s\S]*Another correction/);
});

test("a minor follow-up still gets an answer; a new minor at the cap stays a note", async () => {
  const env = setup(
    {
      review: [{ summary: "One issue.", findings: [{ ...finding, severity: "minor" }] }],
      fix: [reply, reply, fix("n\n    + 2")],
      verify: [
        verdict("follow-up"),
        verdict("follow-up"),
        (keys) => ({
          ...verdict("resolved")(keys),
          findings: [{ ...finding, severity: "minor", line: 3, body: "Not blocking." }],
        }),
      ],
    },
    { dryRun: true, config: { maxExchanges: 3 } },
  );
  const done = await env.run();
  assert.equal(env.calls.fix, 3);
  assert.equal(done.resolved, 1);
  assert.equal(done.deferred, 0);
  assert.ok(!env.store.pr.labels.includes("needs-author"));
  assert.match(env.store.comments.at(-1)?.body ?? "", /Not blocking/);
});

test("findings from a partial verification wait for the next round on resume", async () => {
  const stop = new AbortController();
  const options = { fixCutoff: stop.signal };
  const env = setup(
    {
      review: [{ summary: "Two issues.", findings: [finding, { ...finding, line: 1 }] }],
      fix: [
        (dir) => {
          stop.abort();
          return fix("n\n    + 1")(dir);
        },
        reply,
        fix("n\n    + 1\n    + 2"),
      ],
      verify: [
        (keys) => ({
          ...verdict("resolved")(keys),
          findings: [{ ...finding, line: 3, severity: "minor" }],
        }),
        (keys) => {
          assert.deepEqual(keys, ["a.ts:+1"]);
          return verdict("resolved")(keys);
        },
        (keys) => ({
          ...verdict("resolved")(keys),
          findings: [{ ...finding, line: 4, severity: "minor", body: "Advisory only." }],
        }),
      ],
    },
    options,
  );
  env.store.liveDiff = async () => git(env.origin, "diff", "main...ferns");
  const paused = await env.run();
  env.store.pr.headSha = paused.commits[0];
  options.fixCutoff = new AbortController().signal;
  assert.equal((await env.run()).resolved, 3);
  assert.match(env.store.comments.at(-1)?.body ?? "", /Advisory only/);
});
