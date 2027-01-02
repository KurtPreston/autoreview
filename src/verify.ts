/** The reviewer's judgement of the fixer's answers. */
import { collectDecisions } from "./decisions.ts";
import { formatDiff } from "./diff.ts";
import type { PullRequest, Thread } from "./forge.ts";
import type { Run } from "./loop.ts";
import { compose, type Marker } from "./markers.ts";
import { common, guidanceFor, modeText, render } from "./prompts.ts";
import { diffAnchors, holdNextRound, postFindings, reviewNew } from "./review.ts";
import { opener, status } from "./status.ts";
import { decisionText, describe, DIFF_LIMIT, finalNote, sameLatest, tidy } from "./threads.ts";

/** The reviewer judges every answered thread at once, and checks this round's changes. */
export async function verifyRound(
  run: Run,
  pr: PullRequest,
  {
    round,
    start,
    partial = false,
    threads,
  }: { round: number; start: string; partial?: boolean; threads?: Thread[] },
): Promise<void> {
  const existing = threads ?? (await collectDecisions(run, pr)).threads;
  const waiting = existing.filter((t) => status(t) === "verify");
  const end = await run.checkout.head();
  const changes = start === end ? "" : await run.checkout.diff(start, end);
  if (waiting.length === 0) {
    if (changes.trim() !== "") {
      await run.progress.round(round, "reviewing round changes");
      await reviewNew(run, pr, {
        last: start,
        diff: changes,
        head: end,
        round: round + 1,
        roundChanges: true,
        holdForNextRound: partial,
      });
    }
    return;
  }
  const before = partial
    ? new Set(existing.flatMap((thread) => thread.comments.map((comment) => comment.id)))
    : undefined;

  // Ask for verdicts, with the round's changes
  await run.progress.round(round, "verifying answers");
  const task = render("verify", {
    ...modeText(run.config),
    common: common(pr, run.config, guidanceFor(run, "reviewer")),
    threads: waiting
      .map((thread) => `### ${thread.key}\n\n${finalNote(run, thread)}${describe(thread)}`)
      .join("\n\n"),
    changes: changes
      ? formatDiff(changes, { limit: DIFF_LIMIT, range: `${start}..HEAD` })
      : "```diff\n(no changes)\n```",
  });
  const verification = await run.agents.verify(
    task,
    waiting.map((t) => t.key),
  );
  await tidy(run);

  // Reconcile before posting verdicts in case an author decision arrived during verification
  const latest = (await collectDecisions(run, pr)).threads;

  // Post each verdict, resolving what's settled; a follow-up with a decision is a ruling
  let createdNextRound = false;
  for (const { key, verdict, body, decision } of verification.threads) {
    const thread = waiting.find((t) => t.key === key);
    const current = thread && latest.find((t) => t.id === thread.id);
    if (
      !thread ||
      !current ||
      status(current) !== "verify" ||
      !sameLatest(current, thread.comments.at(-1))
    ) {
      continue;
    }
    const value = verdict === "follow-up" && decision ? "ruling" : verdict;
    if (value === "follow-up" || value === "ruling") {
      createdNextRound = true;
    }
    const marker: Marker = { role: "reviewer", kind: "verdict", value };
    if (verdict === "defer") {
      marker.deferred = true;
    }
    let text = body;
    if (decision) {
      marker.decision = decision;
      text = `${text}\n\n${decisionText(decision)}`;
    }
    const label = value === "defer" ? "for the author" : value;
    const header = `**Autoreview reviewer** · ${run.config.reviewer.model} · ${label}${decision && value === "resolved" ? " · decision" : ""}`;
    await run.reviewer.reply(run.number, current, compose(header, text, marker));
    // A person who opened a thread resolves it themselves
    if (verdict === "resolved" && opener(current) !== "person") {
      await run.reviewer.resolve(current);
    }
  }

  // New findings may only sit on lines this round added; those the pull request's own diff
  // doesn't show, such as a line a fix restored to the base's, become notes for the author
  const anchors = await diffAnchors(run, {
    findings: verification.findings,
    sources: [{ diff: changes, range: `${start}..${end}` }],
    context: false,
  });
  const { notes, unshown, posted } = await postFindings(run, end, {
    findings: verification.findings,
    anchors,
    round: round + 1,
  });
  if (before && (createdNextRound || posted > 0)) {
    await holdNextRound(run, before);
  }
  if (unshown.length > 0) {
    await run.reviewer.comment(
      run.number,
      compose(
        `**Autoreview reviewer** · ${run.config.reviewer.model}`,
        ["Outside the diff, for the author:", ...unshown].join("\n\n"),
        { role: "reviewer", kind: "notes" },
      ),
    );
  }
  if (notes.length > unshown.length) {
    run.log(`dropped ${notes.length - unshown.length} findings outside this round's changes`);
  }
}
