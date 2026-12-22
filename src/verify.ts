/** The reviewer's judgement of the fixer's answers. */
import type { PullRequest } from "./forge.ts";
import { diffLines } from "./git.ts";
import type { Run } from "./loop.ts";
import { compose, readMarker, type Marker } from "./markers.ts";
import { clip, common, guidanceFor, modeText, render } from "./prompts.ts";
import { postFindings } from "./review.ts";
import { opener, status } from "./status.ts";
import { decisionText, describe, DIFF_LIMIT, finalNote, tidy } from "./threads.ts";

/** The reviewer judges every answered thread at once, and checks this round's changes. */
export async function verifyRound(
  run: Run,
  pr: PullRequest,
  { round, start, partial = false }: { round: number; start: string; partial?: boolean },
): Promise<void> {
  const existing = await run.reviewer.threads(run.number);
  const waiting = existing.filter((t) => status(t) === "verify");
  if (waiting.length === 0) {
    return;
  }
  const before = partial
    ? new Set(existing.flatMap((thread) => thread.comments.map((comment) => comment.id)))
    : undefined;

  // Ask for verdicts, with the round's changes
  await run.progress.round(round, "verifying answers");
  const end = await run.checkout.head();
  const changes = start === end ? "" : await run.checkout.diff(start, end);
  const task = render("verify", {
    ...modeText(run.config),
    common: common(pr, run.config, guidanceFor(run, "reviewer")),
    threads: waiting
      .map((thread) => `### ${thread.key}\n\n${finalNote(run, thread)}${describe(thread)}`)
      .join("\n\n"),
    changes:
      clip(changes, DIFF_LIMIT, `run git diff ${start}..HEAD for the rest`) || "(no changes)",
  });
  const verification = await run.agents.verify(
    task,
    waiting.map((t) => t.key),
  );
  await tidy(run);

  // Post each verdict, resolving what's settled; a follow-up with a decision is a ruling
  let createdNextRound = false;
  for (const { key, verdict, body, decision } of verification.threads) {
    const thread = waiting.find((t) => t.key === key);
    if (!thread) {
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
    await run.reviewer.reply(run.number, thread, compose(header, text, marker));
    // A person who opened a thread resolves it themselves
    if (verdict === "resolved" && opener(thread) !== "person") {
      await run.reviewer.resolve(thread);
    }
  }

  // New findings may only sit on lines this round added; those the pull request's own diff
  // doesn't show, such as a line a fix restored to the base's, become notes for the author
  const { notes, unshown, posted } = await postFindings(run, end, {
    findings: verification.findings,
    anchors: diffLines(changes, false),
    round: round + 1,
  });
  if (before && (createdNextRound || posted > 0)) {
    const after = await run.reviewer.threads(run.number);
    const added = after.flatMap((thread) =>
      thread.comments
        .filter((comment) => !before.has(comment.id) && nextRoundComment(comment.body))
        .map((comment) => comment.id),
    );
    if (added.length > 0) {
      run.nextRound = [...new Set([...(run.nextRound ?? []), ...added])];
    }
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

/** Whether a reviewer comment opens or reopens work for the next round. */
function nextRoundComment(body: string): boolean {
  const marker = readMarker(body);
  return (
    marker?.role === "reviewer" &&
    !marker.deferred &&
    (marker.kind === "finding" ||
      (marker.kind === "verdict" && (marker.value === "follow-up" || marker.value === "ruling")))
  );
}
