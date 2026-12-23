import type { Comment, PullRequest, Thread } from "./forge.ts";
import type { Outcome, Run } from "./loop.ts";
import { compose, plainText, readMarker, type Marker } from "./markers.ts";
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
  const message = [
    `Time budget reached at ${head.slice(0, 7)}. ${outcome.paused}`,
    "Review is incomplete. Rerun this workflow or wait for the next eligible run to resume.",
    ...advisoryNotes(run),
  ];
  run.log(message.join(" "));
  await forge.comment(run.number, compose("**Autoreview** · paused", message.join("\n\n"), marker));
  return outcome;
}

/** Group threads and active CI-fix comments the way the summary reports and labels them. */
export function summaryItems(
  run: Run,
  pr: PullRequest,
  { threads, comments }: { threads: Thread[]; comments: Comment[] },
): { resolved: number; deferred: string[]; decided: string[]; waiting: string[] } {
  let resolved = 0;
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
      resolved++;
      const decision = openDecision(thread);
      if (decision) {
        decided.push(`- ${where}: ${decision.chose} Alternative: ${decision.alternative}`);
      }
    } else if (forAuthor(run, thread)) {
      deferred.push(`- ${where}: ${first}`);
    } else if (state === "waiting" || (state === "verify" && !run.roles.review)) {
      // Answered, and left for whoever opened it to settle
      waiting.push(`- ${where}: ${first}`);
    }
  }

  // Include active CI-fix deferrals and decisions recorded for this head
  for (const comment of comments) {
    const marker = readMarker(comment.body);
    if (marker?.kind !== "ci-fix" || marker.head !== pr.headSha) {
      continue;
    }
    if (marker.deferred) {
      const first = plainText(comment.body).split("\n")[0];
      deferred.push(`- CI checks: ${first}`);
    } else if (marker.decision) {
      decided.push(
        `- CI checks: ${marker.decision.chose} Alternative: ${marker.decision.alternative}`,
      );
    }
  }

  return { resolved, deferred, decided, waiting };
}

/** Count where every thread ended, post the summary, and label what's left to the author. */
export async function summarise(run: Run, pr: PullRequest, outcome: Outcome): Promise<void> {
  const { resolved, deferred, decided, waiting } = summaryItems(run, pr, {
    threads: await run.reviewer.threads(run.number),
    comments: await run.reviewer.comments(run.number),
  });
  outcome.resolved = resolved;
  outcome.deferred = deferred.length;
  outcome.decided = decided.length;
  outcome.waiting = waiting.length;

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
  const head = await run.checkout.head();
  const { forge, role } = voice(run);
  const marker: Marker = {
    role,
    kind: "summary",
    head: run.push ? head : pr.headSha,
    baseRef: pr.baseRef,
  };
  await forge.comment(
    run.number,
    compose("**Autoreview** · summary", sections.join("\n\n"), marker),
  );

  // Label the pull request while anything waits on the author, or is left for them to review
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
