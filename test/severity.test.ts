import "./scratch.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compose, readMarker } from "../src/markers.ts";
import type { Store } from "../src/memory.ts";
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
  assert.deepEqual(readMarker(env.store.comments.at(-1)?.body ?? "")?.handoff?.items, []);
  assert.equal(env.store.statuses?.[done.commits[0]].state, "success");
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

test("resolving the last pending answer during a later-round pause keeps the round and threshold", async () => {
  const stop = new AbortController();
  const options = { workSignal: stop.signal, config: { maxRounds: 2 } };
  const env = setup(
    {
      review: [
        { summary: "Initial.", findings: [finding] },
        {
          summary: "Unverified fix.",
          findings: [
            { ...finding, line: 4, severity: "nit", body: "Late nit." },
            { ...finding, line: 5, severity: "minor", body: "Late minor." },
            { ...finding, line: 6, severity: "major", body: "Real bug." },
          ],
        },
      ],
      fix: [fix("n\n    * 2\n    + 1"), fix("n\n    * 2\n    + 2\n    + 3\n    + 4")],
      verify: [
        (keys) => ({
          ...verdict("resolved")(keys),
          findings: [{ ...finding, line: 3, severity: "minor", body: "Round two fix." }],
        }),
        () => {
          stop.abort(new Error("work deadline"));
          throw stop.signal.reason;
        },
      ],
    },
    options,
  );
  env.store.liveDiff = async () => git(env.origin, "diff", "main...ferns");

  const paused = await env.run();
  const head = paused.commits.at(-1)!;
  const marker = readMarker(env.store.comments.at(-1)?.body ?? "");
  assert.equal(marker?.kind, "checkpoint");
  assert.equal(marker.round, 2);
  assert.notEqual(marker.reviewedHead, head);

  // Resolve the last pending answer externally while paused on the same head.
  const pending = env.store.threads.find((thread) => thread.key === "a.ts:+3");
  assert.ok(pending);
  pending.resolved = true;

  env.store.pr.headSha = head;
  options.workSignal = new AbortController().signal;
  const done = await env.run();
  assert.equal(env.calls.review, 2);
  assert.equal(env.calls.fix, 2);
  assert.equal(done.resolved, 2);
  assert.equal(done.deferred, 1);
  assert.deepEqual(
    env.store.threads.map((thread) => thread.line),
    [2, 3, 6],
  );
  const summary = env.store.comments.at(-1)?.body ?? "";
  assert.match(summary, /Late nit[\s\S]*Late minor/);
  assert.match(env.store.threads[2].comments.at(-1)?.body ?? "", /Still unsettled after 2 rounds/);
});

test("a person replying to the last pending answer during a later-round pause keeps the threshold and cap", async () => {
  const stop = new AbortController();
  const options = { workSignal: stop.signal, config: { maxRounds: 2 } };
  const env = setup(
    {
      review: [
        { summary: "Initial.", findings: [finding] },
        {
          summary: "Unverified fix.",
          findings: [
            { ...finding, line: 4, severity: "nit", body: "Late nit." },
            { ...finding, line: 5, severity: "minor", body: "Late minor." },
            { ...finding, line: 6, severity: "major", body: "Real bug." },
          ],
        },
      ],
      fix: [fix("n\n    * 2\n    + 1"), fix("n\n    * 2\n    + 2\n    + 3\n    + 4"), reply],
      verify: [
        (keys) => ({
          ...verdict("resolved")(keys),
          findings: [{ ...finding, line: 3, severity: "minor", body: "Round two fix." }],
        }),
        () => {
          stop.abort(new Error("work deadline"));
          throw stop.signal.reason;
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

  const paused = await env.run();
  const head = paused.commits.at(-1)!;
  const pending = env.store.threads.find((thread) => thread.key === "a.ts:+3");
  assert.ok(pending);
  pending.comments.push({
    id: 99,
    author: "kurt",
    body: "Please also clarify this.",
    createdAt: "",
  });

  env.store.pr.headSha = head;
  options.workSignal = new AbortController().signal;
  const done = await env.run();
  assert.equal(env.calls.review, 2);
  assert.equal(env.calls.fix, 3);
  assert.equal(done.resolved, 2);
  assert.equal(done.deferred, 1);
  assert.deepEqual(
    env.store.threads.map((thread) => thread.line),
    [2, 3, 6],
  );
  const summary = env.store.comments.at(-1)?.body ?? "";
  assert.match(summary, /Late nit[\s\S]*Late minor/);
  assert.match(env.store.threads[2].comments.at(-1)?.body ?? "", /Still unsettled after 2 rounds/);
});

test("low-severity findings on changed lines stay nonblocking notes even when taken or unshown", async () => {
  const env = setup({
    review: [{ summary: "Initial.", findings: [finding] }],
    fix: [
      (dir) => {
        writeFileSync(join(dir, "README.md"), "hi\n");
        return fix("n * 3")(dir);
      },
    ],
    verify: [
      (keys) => ({
        ...verdict("resolved")(keys),
        findings: [
          { ...finding, line: 2, severity: "nit", body: "Duplicate-line nit." },
          {
            path: "README.md",
            line: 1,
            severity: "nit",
            body: "Restored-line nit.",
            forAuthor: false,
          },
          { ...finding, line: 1, severity: "nit", body: "Untouched-line nit." },
        ],
      }),
    ],
  });

  // Modify README.md on ferns so the fixer can restore it to match main (in round diff, not PR diff).
  git(env.work, "checkout", "--quiet", "ferns");
  writeFileSync(join(env.work, "README.md"), "hello\n");
  git(env.work, "commit", "--quiet", "-am", "Change README");
  git(env.work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  git(env.work, "checkout", "--quiet", "--detach");
  env.store.pr.headSha = git(env.work, "rev-parse", "HEAD");
  env.store.liveDiff = async () => git(env.origin, "diff", "main...ferns");

  const done = await env.run();
  assert.equal(done.resolved, 1);
  assert.equal(done.deferred, 0);
  assert.equal(env.store.threads.length, 1);
  assert.ok(!env.store.comments.some((comment) => readMarker(comment.body)?.kind === "notes"));
  const summary = env.store.comments.at(-1)?.body ?? "";
  assert.match(
    summary,
    /Nonblocking review notes:[\s\S]*Duplicate-line nit[\s\S]*Restored-line nit/,
  );
  assert.doesNotMatch(summary, /Untouched-line nit/);
});

test("unverified round fallback uses the full round diff, skips recheck, and ignores context lines", async () => {
  const stop = new AbortController();
  const options = {
    workSignal: stop.signal,
    config: { maxRounds: 2 },
    seed(store: Store) {
      store.threads.push({
        id: "90",
        key: "README.md:+2",
        path: "README.md",
        line: 2,
        side: "new",
        resolved: false,
        comments: [
          {
            id: 90,
            author: "reviewer-bot",
            body: compose("x", "Author call.", { role: "reviewer", kind: "finding" }),
            createdAt: "",
          },
          {
            id: 91,
            author: "fixer-bot",
            body: compose("x", "Deferred to author.", {
              role: "fixer",
              kind: "answer",
              deferred: true,
            }),
            createdAt: "",
          },
        ],
      });
    },
  };
  const env = setup(
    {
      review: [
        { summary: "Initial.", findings: [finding] },
        {
          summary: "Unverified fix.",
          findings: [
            { ...finding, line: 1, severity: "major", body: "Unchanged context line." },
            {
              path: "README.md",
              line: 1,
              severity: "major",
              body: "Restored file concern.",
              forAuthor: false,
            },
            { ...finding, line: 4, severity: "minor", body: "Late minor." },
            { ...finding, line: 6, severity: "major", body: "Real bug." },
          ],
        },
      ],
      fix: [
        fix("n\n    * 2\n    + 1"),
        (dir) => {
          writeFileSync(join(dir, "README.md"), "hi\n");
          return fix("n\n    * 2\n    + 2\n    + 3\n    + 4")(dir);
        },
      ],
      verify: [
        (keys) => ({
          ...verdict("resolved")(keys),
          findings: [{ ...finding, line: 3, severity: "minor", body: "Round two fix." }],
        }),
        () => {
          stop.abort(new Error("work deadline"));
          throw stop.signal.reason;
        },
      ],
    },
    options,
  );

  // Modify README.md on ferns so the round-2 fix restores it to match main (absent from PR diff).
  git(env.work, "checkout", "--quiet", "ferns");
  writeFileSync(join(env.work, "README.md"), "hello\n");
  git(env.work, "commit", "--quiet", "-am", "Change README");
  git(env.work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  git(env.work, "checkout", "--quiet", "--detach");
  env.store.pr.headSha = git(env.work, "rev-parse", "HEAD");
  env.store.liveDiff = async () => git(env.origin, "diff", "main...ferns");

  const paused = await env.run();
  const head = paused.commits.at(-1)!;
  assert.equal(env.calls.verify, 2);

  // Externally resolve the last pending answer so resume falls back to reviewing the round diff.
  const pending = env.store.threads.find((thread) => thread.key === "a.ts:+3");
  assert.ok(pending);
  pending.resolved = true;

  env.store.pr.headSha = head;
  options.workSignal = new AbortController().signal;
  const done = await env.run();

  // No recheck call ran for the author-deferred thread, and the full round diff included README.md.
  assert.equal(env.calls.review, 2);
  assert.equal(env.calls.verify, 2);
  assert.match(env.reviews[1], /diff --git a\/README\.md b\/README\.md/);

  // Only the changed-line major opened a thread; the context-line finding was dropped; the
  // restored-file finding went to the review's outside-the-diff notes.
  assert.equal(done.resolved, 2);
  assert.equal(done.deferred, 2);
  assert.deepEqual(
    env.store.threads.map((thread) => thread.key),
    ["README.md:+2", "a.ts:+2", "a.ts:+3", "a.ts:+6"],
  );
  assert.equal(env.store.threads[0].resolved, false);
  const reviewComment = env.store.comments
    .filter((comment) => readMarker(comment.body)?.kind === "review")
    .at(-1)?.body;
  assert.match(
    reviewComment ?? "",
    /Outside the diff, for the author:[\s\S]*Restored file concern/,
  );
  assert.doesNotMatch(reviewComment ?? "", /Unchanged context line/);
  const summary = env.store.comments.at(-1)?.body ?? "";
  assert.match(summary, /Nonblocking review notes:[\s\S]*Late minor/);
});
