import type { PullRequest } from "./forge.ts";
import type { Outcome, Run } from "./loop.ts";
import { compose, plainText, readMarker, type Marker } from "./markers.ts";
import { openDecision, status } from "./status.ts";
import { forAuthor, involved, voice } from "./threads.ts";

/** A paused thread or CI failure can be settled externally before the next run. */
export async function resuming(run: Run, pr: PullRequest): Promise<boolean> {
  const comments = await run.reviewer.comments(run.number);
  const last = comments
    .map((comment) => readMarker(comment.body))
    .findLast((marker) => marker?.kind === "checkpoint" || marker?.kind === "summary");
  return last?.kind === "checkpoint" && last.head === pr.headSha && last.baseRef === pr.baseRef;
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
    baseRef: pr.baseRef,
  };
  const message = [
    `Time budget reached at ${head.slice(0, 7)}. ${outcome.paused}`,
    "Review is incomplete. Rerun this workflow or wait for the next eligible run to resume.",
  ];
  run.log(message.join(" "));
  await forge.comment(run.number, compose("**Autoreview** · paused", message.join("\n\n"), marker));
  return outcome;
}

/** Count where every thread ended, post the summary, and label what's left to the author. */
export async function summarise(run: Run, pr: PullRequest, outcome: Outcome): Promise<void> {
  const deferred: string[] = [];
  const decided: string[] = [];
  const waiting: string[] = [];
  for (const thread of await run.reviewer.threads(run.number)) {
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
        outcome.decided++;
        decided.push(`- ${where}: ${decision.chose} Alternative: ${decision.alternative}`);
      }
    } else if (forAuthor(run, thread)) {
      outcome.deferred++;
      deferred.push(`- ${where}: ${first}`);
    } else if (state === "waiting" || (state === "verify" && !run.roles.review)) {
      // Answered, and left for whoever opened it to settle
      outcome.waiting++;
      waiting.push(`- ${where}: ${first}`);
    }
  }

  // Include active CI-fix deferrals and decisions recorded for this head
  for (const comment of await run.reviewer.comments(run.number)) {
    const marker = readMarker(comment.body);
    if (marker?.kind !== "ci-fix" || marker.head !== pr.headSha) {
      continue;
    }
    if (marker.deferred) {
      const first = plainText(comment.body).split("\n")[0];
      outcome.deferred++;
      deferred.push(`- CI checks: ${first}`);
    } else if (marker.decision) {
      outcome.decided++;
      decided.push(
        `- CI checks: ${marker.decision.chose} Alternative: ${marker.decision.alternative}`,
      );
    }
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
