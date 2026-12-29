/** Fixing failing CI checks on the pull request's head commit. */
import { collectDecisions } from "./decisions.ts";
import type { FailedCheck, PullRequest } from "./forge.ts";
import { changedFiles, type Checkout } from "./git.ts";
import {
  admitFix,
  checked,
  checkSets,
  checksList,
  heavyDeny,
  publishFix,
  runnable,
} from "./fix.ts";
import type { Outcome, Run } from "./loop.ts";
import { compose, readMarker, type Marker } from "./markers.ts";
import { clip, common, guidanceFor, isolatedCheckoutNote, modeText, render } from "./prompts.ts";
import type { Answer } from "./schemas.ts";
import { decisionText } from "./threads.ts";

/** Consecutive CI-fix commits autoreview will try before deferring to the author. */
export const MAX_CI_ATTEMPTS = 2;

/** Maximum characters of failure output per check, and across all checks combined. */
const CHECK_OUTPUT_LIMIT = 8_000;
const TOTAL_FAILURES_LIMIT = 24_000;

export interface CiResult {
  /** Whether a CI failure was handled (fixed, replied to, or deferred). */
  acted: boolean;
  /** Set when the push was rejected because the branch moved. */
  stopped?: string;
}

/**
 * Notice failing CI checks on the pull request's head and ask the fixer to repair them.
 * Already-handled heads are skipped, and more than `MAX_CI_ATTEMPTS` consecutive autofix
 * attempts defer to the author.
 */
export async function fixCi(run: Run, pr: PullRequest, outcome: Outcome): Promise<CiResult> {
  if (!run.roles.fix || !run.config.fixChecks || !run.reviewer.failedChecks) {
    return { acted: false };
  }

  // Reading checks is best effort: a token without checks:read logs and carries on
  let failed: FailedCheck[];
  try {
    failed = await run.reviewer.failedChecks(pr.headSha);
  } catch (error) {
    run.log(`couldn't read CI checks: ${(error as Error).message}`);
    return { acted: false };
  }
  if (failed.length === 0) {
    return { acted: false };
  }

  // Skip if this head was already handled; defer if consecutive attempts hit the cap
  const comments = await run.reviewer.comments(run.number);
  const ciMarkers = comments
    .map((comment) => readMarker(comment.body))
    .filter((marker): marker is Marker => marker?.kind === "ci-fix");
  if (ciMarkers.some((marker) => marker.head === pr.headSha)) {
    return { acted: false };
  }
  const chain = await ownChain(run.checkout, pr.headSha);
  const attempts = ciMarkers.filter(
    (marker) => marker.value === "fix" && marker.head !== undefined && chain.has(marker.head),
  ).length;
  if (attempts >= MAX_CI_ATTEMPTS) {
    const names = failed.map((check) => `\`${check.name}\``).join(", ");
    await postCiComment(run, pr.headSha, {
      answer: {
        action: "defer",
        body: `CI is still failing (${names}) after ${attempts} consecutive autofix attempts, so this is yours to decide.`,
      },
    });
    return { acted: true };
  }

  // Ask the fixer to diagnose and repair the failing checks
  await collectDecisions(run, pr, { comments });
  const count = `${failed.length} failing CI check${failed.length === 1 ? "" : "s"}`;
  run.log(`fixing ${count}: ${failed.map((check) => check.name).join(", ")}`);
  await run.progress.working(`Fixing ${count}`);
  const deny = await heavyDeny(run);
  const changed = changedFiles(await run.reviewer.diff(run.number));
  const sets = await checkSets(run, changed);
  const task = render("ci-fix", {
    ...modeText(run.config),
    common: common(pr, run.config, guidanceFor(run, "fixer")),
    isolatedNote: isolatedCheckoutNote(run.checkout.isolated),
    checks: checksList(runnable(run, sets)),
    failures: formatFailures(failed),
  });
  if (!(await admitFix(run))) {
    outcome.paused = `${count} still to investigate.`;
    return { acted: false };
  }
  let answer = await run.agents.fix(task, deny);
  if (answer.action === "fix") {
    answer = await checked(run, { answer, deny });
  } else {
    await run.checkout.discard();
  }

  // Push before commenting, so the commit the comment cites exists
  const result = await publishFix(run, pr, { answer, outcome });
  if ("stopped" in result) {
    return { acted: true, stopped: result.stopped };
  } else if ("rejected" in result) {
    await postCiComment(run, pr.headSha, {
      answer: { action: "defer", body: result.rejected },
    });
    return { acted: true };
  } else if (run.push && result.commit) {
    await run.progress.working("Pushed CI fix", result.commit);
  }
  await postCiComment(run, pr.headSha, result);
  return { acted: true };
}

/**
 * The commit chain back to and including the latest commit not made by autoreview.
 * A `ci-fix` comment whose `head` sits in this set counts toward the current streak
 * of consecutive autofix attempts; an author commit starts a new streak.
 */
export async function ownChain(checkout: Checkout, head: string): Promise<Set<string>> {
  const seen = new Set<string>([head]);
  let sha = head;
  while (await checkout.isOwn(sha)) {
    const parents = (await checkout.git("rev-list", "--parents", "-n", "1", sha)).trim().split(" ");
    if (parents.length < 2) {
      break;
    }
    sha = parents[1];
    if (seen.has(sha)) {
      break;
    }
    seen.add(sha);
  }
  return seen;
}

/** Format failing checks for the fixer's prompt, clipping long logs. */
function formatFailures(checks: FailedCheck[]): string {
  const sections = checks.map((check) => {
    const lines = [`### ${check.name}`];
    if (check.url) {
      lines.push(`URL: ${check.url}`);
    }
    if (check.summary) {
      lines.push(check.summary);
    }
    if (check.output) {
      const clipped = clip(
        check.output,
        CHECK_OUTPUT_LIMIT,
        "reproduce locally to see the full output",
      );
      lines.push(`\`\`\`\n${clipped}\n\`\`\``);
    }
    return lines.join("\n\n");
  });
  return clip(
    sections.join("\n\n"),
    TOTAL_FAILURES_LIMIT,
    "reproduce the remaining failures locally",
  );
}

/** Post the fixer's CI-fix outcome as a top-level pull request comment. */
async function postCiComment(
  run: Run,
  head: string,
  { answer, commit }: { answer: Answer; commit?: string },
): Promise<void> {
  const label = {
    fix: `fixed CI in ${commit?.slice(0, 7)}`,
    reply: "CI check note",
    defer: "CI failure for the author",
  }[answer.action];
  const marker: Marker = {
    role: "fixer",
    kind: "ci-fix",
    value: answer.action,
    head,
  };
  if (answer.action === "defer") {
    marker.deferred = true;
  }
  let text = answer.body;
  if (answer.decision) {
    marker.decision = answer.decision;
    text = `${text}\n\n${decisionText(answer.decision)}`;
  }
  const header = `**Autoreview fixer** · ${run.config.fixer.model} · ${label}${answer.decision ? " · decision" : ""}`;
  await run.fixer.comment(run.number, compose(header, text, marker));
}
