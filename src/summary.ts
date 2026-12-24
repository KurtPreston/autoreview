import { positiveId, type Comment, type PullRequest, type Thread } from "./forge.ts";
import type { Outcome, Run } from "./loop.ts";
import {
  compose,
  plainText,
  readMarker,
  type Handoff,
  type Marker,
  type SummaryItem,
} from "./markers.ts";
import { openDecision, status } from "./status.ts";
import { forAuthor, involved, voice } from "./threads.ts";

function advisoryNotes(run: Run): string[] {
  return run.advisories.length ? ["Nonblocking review notes:", ...run.advisories] : [];
}

/** Leave unfinished work with the agents, not the author. A checkpoint is never a summary. */
export async function checkpoint(run: Run, pr: PullRequest, outcome: Outcome): Promise<Outcome> {
  const { forge, role } = voice(run);
  const head = outcome.commits.at(-1) ?? pr.headSha;
  const marker: Marker = {
    kind: "checkpoint",
    role,
    head,
    reviewedHead: run.reviewedHead,
    round: run.round,
    nextRound: run.nextRound?.length ? run.nextRound : undefined,
    baseRef: pr.baseRef,
  };
  const heading =
    run.fixCutoff?.aborted || run.workSignal?.aborted
      ? `Time budget reached at ${head.slice(0, 7)}.`
      : `Paused at ${head.slice(0, 7)}.`;
  const message = [
    `${heading} ${outcome.paused}`,
    "Review is incomplete. Rerun this workflow or wait for the next eligible run to resume.",
    ...advisoryNotes(run),
  ];
  run.log(message.join(" "));
  await forge.comment(run.number, compose("**Autoreview** · paused", message.join("\n\n"), marker));
  return outcome;
}

/** Count where every thread ended, post the summary, and label what's left to the author. */
export async function summarise(
  run: Run,
  pr: PullRequest,
  { outcome, threads, idle }: { outcome: Outcome; threads: Thread[]; idle: boolean },
): Promise<void> {
  const head = run.progress.head;
  const handoff: Handoff = { version: 1, pr: positiveId(run.number), items: [] };
  const decisions: SummaryItem[] = [];
  const deferred: string[] = [];
  const decided: string[] = [];
  const waiting: string[] = [];
  for (const thread of threads) {
    // Threads autoreview never took part in aren't its to report
    if (!involved(thread)) {
      continue;
    }
    const where = `\`${thread.path}:${thread.line}\``;
    const first = plainText(thread.comments[0].body).split("\n")[0];
    const state = status(thread);
    if (state === "resolved") {
      outcome.resolved++;
      const decision = openDecision(thread);
      if (decision) {
        decisions.push({ kind: "thread", commentId: positiveId(thread.comments[0].id) });
        decided.push(`- ${where}: ${decision.chose} Alternative: ${decision.alternative}`);
      }
    } else if (forAuthor(run, thread)) {
      handoff.items.push({ kind: "thread", commentId: positiveId(thread.comments[0].id) });
      deferred.push(`- ${where}: ${first}`);
    } else if (state === "waiting" || (state === "verify" && !run.roles.review)) {
      // Answered, and left for whoever opened it to settle
      waiting.push(`- ${where}: ${first}`);
    }
  }

  // Deferrals expire on a push. A CI fix's decision belongs to the head it repaired.
  const comments = await run.reviewer.comments(run.number);
  for (const comment of comments) {
    const marker = readMarker(comment.body);
    if (marker?.kind !== "ci-fix" || marker.head !== (marker.deferred ? head : pr.headSha)) {
      continue;
    }
    if (marker.deferred) {
      const first = plainText(comment.body).split("\n")[0];
      handoff.items.push({ kind: "ci", commentId: positiveId(comment.id) });
      deferred.push(`- CI checks: ${first}`);
    } else if (marker.decision) {
      decisions.push({ kind: "ci", commentId: positiveId(comment.id) });
      decided.push(
        `- CI checks: ${marker.decision.chose} Alternative: ${marker.decision.alternative}`,
      );
    }
  }
  outcome.deferred = handoff.items.length;
  outcome.decided = decisions.length;
  outcome.waiting = waiting.length;

  // A same-head resolution or acknowledgement can clear a label without any agent work.
  const staleDefer =
    run.accepted.size > 0 && pr.labels.includes(run.config.deferLabel) && !outcome.deferred;
  const staleDecision = pr.labels.includes(run.config.decisionLabel) && !outcome.decided;
  if (
    idle &&
    !staleDefer &&
    !staleDecision &&
    summaryCurrent(comments, threads, { head, baseRef: pr.baseRef, handoff, decisions })
  ) {
    await reconcileLabels(run, pr, outcome);
    outcome.skipped = "nothing new to review or answer";
    return;
  }

  // The summary's text: counts, what's left, what was decided, commits, and the cost
  const ofThem = outcome.decided > 0 ? ` (${outcome.decided} decided for you to review)` : "";
  const sections = [`${outcome.resolved} resolved${ofThem}, ${outcome.deferred} for the author.`];
  if (deferred.length > 0) {
    sections.push(`For you to decide:\n\n${deferred.join("\n")}`);
  }
  if (decided.length > 0) {
    sections.push(`Decided for you, to review:\n\n${decided.join("\n")}`);
  }
  if (waiting.length > 0) {
    sections.push(`Answered, and left open for the commenter:\n\n${waiting.join("\n")}`);
  }
  sections.push(...advisoryNotes(run));
  if (outcome.commits.length > 0) {
    sections.push(`Commits this run: ${outcome.commits.map((sha) => sha.slice(0, 7)).join(", ")}`);
  }
  const calls = Object.entries(run.usage).map(([model, count]) => `${model} × ${count}`);
  sections.push(`Agent calls: ${calls.join(", ") || "none"}`);

  // Record the head reviewed, so the next run looks only at newer commits
  const { forge, role } = voice(run);
  const marker: Marker = {
    role,
    kind: "summary",
    head,
    baseRef: pr.baseRef,
    handoff,
    decisions: decisions.length ? decisions : undefined,
  };
  await forge.comment(
    run.number,
    compose("**Autoreview** · summary", sections.join("\n\n"), marker),
  );

  // Label the pull request while anything waits on the author, or is left for them to review
  await reconcileLabels(run, pr, outcome);
}

/** Whether the latest summary already covers this head, handoff and decisions with no unpublished work after it. */
function summaryCurrent(
  comments: Comment[],
  threads: Thread[],
  {
    head,
    baseRef,
    handoff,
    decisions,
  }: { head: string; baseRef: string; handoff: Handoff; decisions: SummaryItem[] },
): boolean {
  const markers = comments.map((comment) => readMarker(comment.body));
  const index = markers.findLastIndex((marker) => marker?.kind === "summary");
  const last = index === -1 ? undefined : markers[index];
  const lastComment = index === -1 ? undefined : comments[index];
  const after = markers.slice(index + 1);
  if (last?.head === head && last.baseRef === baseRef) {
    if (
      after.some(
        (marker) =>
          marker?.kind === "review" ||
          marker?.kind === "checkpoint" ||
          (marker?.kind === "ci-fix" && marker.head === head),
      ) ||
      hasNewerThreadActivity(threads, lastComment)
    ) {
      return false;
    }
    return (
      (last.handoff === undefined || sameHandoff(last.handoff, handoff)) &&
      sameItems(last.decisions ?? [], decisions)
    );
  }
  return (
    handoff.items.length === 0 &&
    sameItems(last?.decisions ?? [], decisions) &&
    !hasNewerThreadActivity(threads, lastComment) &&
    !after.some(
      (marker) =>
        ((marker?.kind === "review" || marker?.kind === "checkpoint") &&
          marker.head === head &&
          marker.baseRef === baseRef) ||
        (marker?.kind === "ci-fix" && marker.head === head && Boolean(marker.decision)),
    )
  );
}

/** Whether autoreview posted inline deliberation comments after the latest summary. */
function hasNewerThreadActivity(threads: Thread[], lastSummary: Comment | undefined): boolean {
  const after = lastSummary ? Date.parse(lastSummary.createdAt) : undefined;
  return threads.some((thread) =>
    thread.comments.some((comment) => {
      if (readMarker(comment.body) === undefined) {
        return false;
      }
      if (after === undefined) {
        return true;
      }
      const at = Date.parse(comment.createdAt);
      return Number.isFinite(after) && Number.isFinite(at) && at > after;
    }),
  );
}

/** Whether a published handoff names the exact same version, pull request and items. */
function sameHandoff(published: Handoff, current: Handoff): boolean {
  return (
    published.version === current.version &&
    published.pr === current.pr &&
    sameItems(published.items, current.items)
  );
}

/** Whether two published item lists name the exact same threads and CI comments. */
function sameItems(published: unknown, current: SummaryItem[]): boolean {
  if (!Array.isArray(published) || published.length !== current.length) {
    return false;
  }
  const left = published.map(itemKey).sort();
  const right = current.map(itemKey).sort();
  return left.every((entry, index) => entry !== undefined && entry === right[index]);
}

function itemKey(item: unknown): string | undefined {
  if (typeof item !== "object" || item === null) {
    return undefined;
  }
  const { kind, commentId } = item as { kind?: unknown; commentId?: unknown };
  if ((kind !== "thread" && kind !== "ci") || typeof commentId !== "number") {
    return undefined;
  }
  return `${kind}:${commentId}`;
}

/** Add or remove both author labels so they match the run's outcome. */
async function reconcileLabels(run: Run, pr: PullRequest, outcome: Outcome): Promise<void> {
  await label(run, pr, { name: run.config.deferLabel, on: outcome.deferred > 0 });
  await label(run, pr, { name: run.config.decisionLabel, on: outcome.decided > 0 });
}

/** Add or remove a label so it matches what the threads say. */
async function label(
  run: Run,
  pr: PullRequest,
  { name, on }: { name: string; on: boolean },
): Promise<void> {
  const { forge } = voice(run);
  if (on && !pr.labels.includes(name)) {
    await forge.addLabel(run.number, name);
  } else if (!on && pr.labels.includes(name)) {
    await forge.removeLabel(run.number, name);
  }
}
