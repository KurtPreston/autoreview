/** Resolving merge conflicts between the pull request's head and its base branch. */
import { AgentTimeoutError } from "./agent.ts";
import { ownChain } from "./ci.ts";
import { collectDecisions } from "./decisions.ts";
import type { Comment, PullRequest } from "./forge.ts";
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
import { decisionText, pullRequestDiff } from "./threads.ts";

/** Consecutive conflict-resolution merge commits autoreview will try before deferring. */
export const MAX_CONFLICT_ATTEMPTS = 2;

const COMMIT_LOG_LIMIT = 4_000;

/** Details of a resolved merge conflict, carried into the subsequent review. */
export interface ConflictResolution {
  /** The pull request head before the conflict-resolution merge commit. */
  from: string;
  /** The base branch commit merged into `from`. */
  base: string;
  /** Paths that conflicted when merging `base` into `from`. */
  paths: string[];
}

export interface ConflictResult {
  /** Whether a merge conflict was handled (resolved or deferred). */
  acted: boolean;
  /** Whether the merge conflict remains deferred to the author on `pr.headSha`. */
  deferred?: boolean;
  /**
   * Outstanding conflict-deferral comment ID, carried into the summary while the conflict
   * remains or can't be checked. With `deferred` unset, the run continues past it.
   */
  deferredCommentId?: number;
  /** The merge commit pushed (or committed in a dry run), when resolved. */
  commit?: string;
  /** Conflicted paths and pre-merge head when resolved, so review inspects both sides. */
  resolution?: ConflictResolution;
  /** Reason a conflict wake-up left a conflict unresolved under an authorization or defer guard. */
  unresolved?: string;
  /** Set when the run cannot proceed safely (branch moved, or mergeability could not be verified). */
  stopped?: string;
}

/** Local mergeability check result, distinguishing confirmed clean merges from inability to check. */
export type Mergeability =
  | { status: "clean" }
  | { status: "conflicting"; paths: string[] }
  | { status: "unknown"; reason: string };

/**
 * Detect merge conflicts between `pr.headSha` and `pr.baseSha` and ask the fixer to resolve
 * them in a merge commit. Heads with an active conflict deferral are skipped, PRs already
 * carrying the configured defer label skip automatic conflict merges without blocking
 * review/recheck, and after `MAX_CONFLICT_ATTEMPTS` consecutive conflict-resolution merges
 * the next conflict defers to the author.
 */
export async function fixConflict(
  run: Run,
  pr: PullRequest,
  outcome: Outcome,
): Promise<ConflictResult> {
  const conflictWakeup = run.reason === "conflict";

  // When resolution is off, check mergeability only if there is an outstanding conflict handoff
  // or an explicit conflict wake-up, so ordinary reviewer-only or fixConflicts: false runs avoid merge-tree.
  if (!run.roles.fix || !run.config.fixConflicts) {
    return skipDisabledConflict(run, pr, conflictWakeup);
  }

  // Check mergeability read-only; only a confirmed clean merge retires an outstanding handoff
  const mergeability = await checkConflicts(run.checkout, pr);
  if (mergeability.status === "clean") {
    if (pr.conflicting === true) {
      const detail = `the forge reports merge conflicts against ${pr.baseRef}, but ${pr.headSha.slice(0, 7)} merges cleanly with ${pr.baseSha.slice(0, 7)}`;
      run.log(detail);
      if (conflictWakeup) {
        return { acted: false, stopped: detail };
      }
    }
    return { acted: false };
  }
  const comments = await run.reviewer.comments(run.number);
  const outstanding = outstandingConflictDeferral(comments);

  // Check unknown mergeability before any same-head deferral short-circuit so explicit conflict
  // wake-ups or forge-reported conflicts fail loudly instead of silently reusing an old handoff.
  if (mergeability.status === "unknown") {
    const detail = `cannot determine mergeability against ${pr.baseRef}: ${mergeability.reason}`;
    run.log(detail);
    if (conflictWakeup || pr.conflicting === true) {
      return { acted: false, stopped: detail, deferredCommentId: outstanding?.id };
    } else if (outstanding && readMarker(outstanding.body)?.head === pr.headSha) {
      return { acted: false, deferred: true, deferredCommentId: outstanding.id };
    }
    return { acted: false, deferredCommentId: outstanding?.id };
  } else if (outstanding && readMarker(outstanding.body)?.head === pr.headSha) {
    return { acted: false, deferred: true, deferredCommentId: outstanding.id };
  }

  // Preserve an outstanding handoff across unrelated commits while the conflict remains, or
  // skip automatic merges when the PR carries the configured defer label for another reason.
  const conflicts = mergeability.paths;
  const conflictMarkers = comments
    .map((comment) => readMarker(comment.body))
    .filter((marker): marker is Marker => marker?.kind === "conflict-fix");
  if (pr.labels.includes(run.config.deferLabel)) {
    if (outstanding) {
      run.log(`preserving deferred merge conflict handoff while ${run.config.deferLabel} is set`);
      return { acted: false, deferred: true, deferredCommentId: outstanding.id };
    }
    run.log(`skipping merge conflict resolution while ${run.config.deferLabel} is set`);
    return {
      acted: false,
      unresolved: conflictWakeup
        ? `merge conflicts against ${pr.baseRef} skipped while ${run.config.deferLabel} is set`
        : undefined,
    };
  }
  const chain = await ownChain(run.checkout, pr.headSha);
  const attempts = conflictMarkers.filter(
    (marker) => marker.value === "fix" && marker.head !== undefined && chain.has(marker.head),
  ).length;
  if (attempts >= MAX_CONFLICT_ATTEMPTS) {
    const names = conflicts.map((path) => `\`${path}\``).join(", ");
    await postConflictComment(run, pr.headSha, {
      answer: {
        action: "defer",
        body: `Merge conflicts against \`${pr.baseRef}\` (${names}) remain after ${attempts} consecutive autofix merge attempts, so this is yours to decide.`,
      },
    });
    return { acted: true, deferred: true };
  }

  // Prepare prompt context and check time/container admission before touching the checkout
  await collectDecisions(run, pr, { comments });
  const count = `${conflicts.length} conflicting file${conflicts.length === 1 ? "" : "s"}`;
  run.log(`resolving merge conflicts against ${pr.baseRef} in ${count}: ${conflicts.join(", ")}`);
  await run.progress.working(`Resolving merge conflicts (${count})`);
  const deny = await heavyDeny(run);
  const changed = [...new Set([...changedFiles(await pullRequestDiff(run, pr)), ...conflicts])];
  const sets = await checkSets(run, changed);
  const base = await run.checkout.mergeBase(pr.headSha, pr.baseSha);
  const [baseCommits, headCommits] = await Promise.all([
    commitLog(run.checkout, base, pr.baseSha),
    commitLog(run.checkout, base, pr.headSha),
  ]);
  const task = render("conflict-fix", {
    ...modeText(run.config),
    common: common(pr, run.config, guidanceFor(run, "fixer")),
    isolatedNote: isolatedCheckoutNote(run.checkout.isolated),
    checks: checksList(runnable(run, sets)),
    baseRef: pr.baseRef,
    baseSha: pr.baseSha.slice(0, 7),
    conflicts: conflicts.map((path) => `- \`${path}\``).join("\n"),
    baseCommits,
    headCommits,
  });
  if (!(await admitFix(run))) {
    outcome.paused = `Merge conflicts against ${pr.baseRef} (${count}) still to resolve.`;
    return { acted: false };
  }

  // Start the real merge so the fixer edits conflict markers directly in the checkout
  await run.checkout.startMerge(pr.baseSha);
  let answer: Answer;
  try {
    answer = await run.agents.fix(task, deny);
    answer = await verifyAndCheckMerge(run, pr, { answer, deny, conflicts });
  } catch (error) {
    if (!(error instanceof AgentTimeoutError)) {
      await restoreCheckout(run.checkout, pr.headSha);
      throw error;
    }
    return handleConflictTimeout(run, pr, error);
  }

  // Only a valid merge fix publishes; a reply-only answer cannot clear a merge conflict
  if (answer.action !== "fix") {
    await restoreCheckout(run.checkout, pr.headSha);
    const deferred: Answer =
      answer.action === "defer" ? answer : { action: "defer", body: answer.body };
    await postConflictComment(run, pr.headSha, { answer: deferred });
    return { acted: true, deferred: true };
  }

  // Commit, validate the two-parent merge, and push before posting the comment
  const expectedParents: readonly [string, string] = [
    pr.headSha.toLowerCase(),
    pr.baseSha.toLowerCase(),
  ];
  const result = await publishFix(run, pr, {
    answer,
    outcome,
    conflictMerge: expectedParents,
    onPush: (commit) => run.progress.working("Pushed merge conflict resolution", commit),
    validate: async (commit) => {
      const parents = await run.checkout.parents(commit);
      if (
        parents.length !== expectedParents.length ||
        parents.some((parent, index) => parent !== expectedParents[index])
      ) {
        return `The merge commit did not have the expected parents (${pr.headSha.slice(0, 7)} and ${pr.baseSha.slice(0, 7)}), so I discarded it and left these conflicts for you.`;
      }
      return undefined;
    },
  });
  if ("stopped" in result) {
    return { acted: true, stopped: result.stopped };
  } else if ("rejected" in result) {
    await postConflictComment(run, pr.headSha, {
      answer: { action: "defer", body: result.rejected },
    });
    return { acted: true, deferred: true };
  } else if (!result.commit) {
    await restoreCheckout(run.checkout, pr.headSha);
    await postConflictComment(run, pr.headSha, {
      answer: {
        action: "defer",
        body: "The merge left the tree unchanged and produced no commit, so these conflicts need the author.",
      },
    });
    return { acted: true, deferred: true };
  }

  await postConflictComment(run, result.commit, result);
  return {
    acted: true,
    commit: result.commit,
    resolution: { from: pr.headSha, base: pr.baseSha, paths: conflicts },
  };
}

/**
 * Recover an unreviewed conflict-resolution merge's parents and conflicting paths from its
 * validated `Autoreview-Conflict` trailer and Git history, so a resumed or follow-up run still
 * reviews both sides of the resolution even when the pull request diff is empty.
 */
export async function conflictResolution(
  checkout: Checkout,
  commit: string,
): Promise<ConflictResolution | undefined> {
  const recorded = await checkout.conflictMerge(commit);
  if (!recorded || recorded.length !== 2) {
    return undefined;
  }
  const parents = await checkout.parents(commit);
  if (parents.length !== 2 || parents[0] !== recorded[0] || parents[1] !== recorded[1]) {
    return undefined;
  }
  const [from, base] = parents;
  if (!(await checkout.hasCommit(from)) || !(await checkout.hasCommit(base))) {
    return undefined;
  }
  const paths = await checkout.conflictingFiles(from, base);
  if (!paths || paths.length === 0) {
    return undefined;
  }
  return { from, base, paths };
}

interface MergeProblems {
  unmerged: string[];
  markers: string[];
}

/** Verify merge state, unmerged entries, and conflict markers; retry once, then run checks. */
async function verifyAndCheckMerge(
  run: Run,
  pr: PullRequest,
  { answer, deny, conflicts }: { answer: Answer; deny: string[]; conflicts: string[] },
): Promise<Answer> {
  if (answer.action !== "fix") {
    await restoreCheckout(run.checkout, pr.headSha);
    return answer;
  }

  // Verify merge state wasn't aborted or committed behind our back, and every conflict is resolved
  const stateError = await mergeIntegrityError(run.checkout, pr.headSha);
  if (stateError) {
    await restoreCheckout(run.checkout, pr.headSha);
    return { action: "defer", body: stateError };
  }
  let problems = await mergeProblems(run.checkout, { stage: true });
  if (hasMergeProblems(problems)) {
    run.log(`merge incomplete (${describeMergeProblems(problems)}); retrying`);
    const retry = await run.agents.fix(mergeProblemRetry(problems), deny);
    if (retry.action !== "fix") {
      await restoreCheckout(run.checkout, pr.headSha);
      return retry;
    }
    const retryStateError = await mergeIntegrityError(run.checkout, pr.headSha);
    if (retryStateError) {
      await restoreCheckout(run.checkout, pr.headSha);
      return { action: "defer", body: retryStateError };
    }
    problems = await mergeProblems(run.checkout, { stage: true });
    if (hasMergeProblems(problems)) {
      await restoreCheckout(run.checkout, pr.headSha);
      return { action: "defer", body: mergeProblemDefer(problems) };
    }
    answer = retry;
  }

  // Run configured checks (which may retry once in the same session), then stage and validate
  // the final index against HEAD before publication
  answer = await checked(run, { answer, deny, paths: conflicts });
  if (answer.action !== "fix") {
    return answer;
  }
  const postCheckError = await mergeIntegrityError(run.checkout, pr.headSha);
  if (postCheckError) {
    await restoreCheckout(run.checkout, pr.headSha);
    return { action: "defer", body: postCheckError };
  }
  const postCheckProblems = await mergeProblems(run.checkout, { stage: true });
  if (hasMergeProblems(postCheckProblems)) {
    await restoreCheckout(run.checkout, pr.headSha);
    return { action: "defer", body: mergeProblemDefer(postCheckProblems, true) };
  }
  return answer;
}

/**
 * Inspect unmerged index entries and conflict markers. Once no unmerged entries remain and
 * `stage` is set, stages remaining working-tree edits so the final staged tree is validated
 * against `HEAD`.
 */
async function mergeProblems(
  checkout: Checkout,
  { stage = false }: { stage?: boolean } = {},
): Promise<MergeProblems> {
  const unmerged = await checkout.unmerged();
  if (stage && unmerged.length === 0) {
    await checkout.git("add", "-A");
    return { unmerged, markers: await checkout.conflictMarkerFiles({ staged: true }) };
  }
  return { unmerged, markers: await checkout.conflictMarkerFiles() };
}

function hasMergeProblems(problems: MergeProblems): boolean {
  return problems.unmerged.length > 0 || problems.markers.length > 0;
}

function describeMergeProblems(problems: MergeProblems): string {
  return [
    problems.unmerged.length > 0 ? `unmerged: ${problems.unmerged.join(", ")}` : "",
    problems.markers.length > 0 ? `conflict markers: ${problems.markers.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("; ");
}

function mergeProblemRetry(problems: MergeProblems): string {
  const details: string[] = [];
  if (problems.unmerged.length > 0) {
    const paths = problems.unmerged.map((path) => `\`${path}\``).join(", ");
    details.push(
      `These conflicted paths are still unmerged in the index: ${paths}. Resolve each one explicitly and stage it with \`git add\` (or \`git rm\` to keep a deletion).`,
    );
  }
  if (problems.markers.length > 0) {
    const paths = problems.markers.map((path) => `\`${path}\``).join(", ");
    details.push(`These files still contain conflict markers: ${paths}.`);
  }
  return [
    "## Merge resolution is incomplete",
    ...details,
    "Finish resolving and staging every conflict without committing or aborting the merge, or answer `defer`. Answer with only the JSON object.",
  ].join("\n\n");
}

function mergeProblemDefer(problems: MergeProblems, afterChecks = false): string {
  const parts: string[] = [];
  if (problems.unmerged.length > 0) {
    const paths = problems.unmerged.map((path) => `\`${path}\``).join(", ");
    parts.push(`unmerged index entries remained in ${paths}`);
  }
  if (problems.markers.length > 0) {
    const paths = problems.markers.map((path) => `\`${path}\``).join(", ");
    parts.push(`conflict markers remained in ${paths}`);
  }
  const summary = parts.join(" and ");
  const capitalised = summary.charAt(0).toUpperCase() + summary.slice(1);
  const when = afterChecks ? " after checks" : "";
  return `${capitalised}${when}, so I discarded the unfinished merge.`;
}

/** Check that HEAD stayed on `expectedHead` and `MERGE_HEAD` is still active. */
async function mergeIntegrityError(
  checkout: Checkout,
  expectedHead: string,
): Promise<string | undefined> {
  if ((await checkout.head()) !== expectedHead) {
    return "The fixer moved HEAD during conflict resolution instead of leaving the merge for Autoreview to commit, so I discarded the unfinished merge.";
  } else if (!(await checkout.merging())) {
    return "The in-progress merge was aborted before commit, so these conflicts need the author.";
  }
  return undefined;
}

/** Restore the checkout to `head` with any in-progress merge aborted and working tree clean. */
async function restoreCheckout(checkout: Checkout, head: string): Promise<void> {
  await checkout.discard();
  if ((await checkout.head()) !== head) {
    await checkout.git("checkout", "--quiet", "--detach", head);
    await checkout.discard();
  }
}

/** Recover safely from a fixer timeout during conflict resolution and defer to the author. */
async function handleConflictTimeout(
  run: Run,
  pr: PullRequest,
  error: AgentTimeoutError,
): Promise<ConflictResult> {
  run.log(`conflict resolution: ${error.message}; discarding changes`);
  const contained = (await run.checkout.execution.recoverAfterTimeout?.()) !== false;
  await restoreCheckout(run.checkout, pr.headSha);
  if ((await run.checkout.head()) !== pr.headSha) {
    throw new Error("checkout HEAD moved after conflict resolution timed out", { cause: error });
  }
  if (!contained) {
    run.log("conflict resolution: host containment unavailable; isolating checkout");
    await run.checkout.isolate(pr.headSha, [pr.headSha, pr.baseSha, run.configSha], {
      signal: run.signal,
    });
  }
  if ((await run.checkout.dirty()) || (await run.checkout.merging())) {
    throw new Error("checkout still dirty after conflict resolution timed out", { cause: error });
  }
  const minutes = run.config.agentTimeoutMinutes;
  await postConflictComment(run, pr.headSha, {
    answer: {
      action: "defer",
      body: `The fixer timed out after ${minutes} ${minutes === 1 ? "minute" : "minutes"} while resolving merge conflicts against \`${pr.baseRef}\`. I discarded its unfinished changes and left this for you.`,
    },
  });
  return { acted: true, deferred: true };
}

/** Summarize commits between `base` and `tip` for the conflict-resolution prompt. */
async function commitLog(
  checkout: Checkout,
  base: string | undefined,
  tip: string,
): Promise<string> {
  const range = base ? `${base}..${tip}` : tip;
  try {
    const out = (await checkout.git("log", "--oneline", "-n", "20", range)).trim();
    if (!out) {
      return "(none)";
    }
    return clip(out, COMMIT_LOG_LIMIT, "inspect git log for the full history");
  } catch {
    return "(unavailable)";
  }
}

/** Reconcile handoffs and conflict wake-ups when automatic conflict fixing is off. */
async function skipDisabledConflict(
  run: Run,
  pr: PullRequest,
  conflictWakeup: boolean,
): Promise<ConflictResult> {
  const outstanding = outstandingConflictDeferral(await run.reviewer.comments(run.number));
  if (!outstanding && !conflictWakeup) {
    return { acted: false };
  }
  const mergeability = await checkConflicts(run.checkout, pr);
  if (mergeability.status === "unknown") {
    run.log(`cannot determine mergeability against ${pr.baseRef}: ${mergeability.reason}`);
  }
  const unresolved =
    conflictWakeup && (mergeability.status !== "clean" || pr.conflicting === true)
      ? !run.roles.fix
        ? `merge conflict resolution requires the ${run.config.fixLabel} label`
        : "merge conflict resolution is disabled (fixConflicts is false)"
      : undefined;
  return {
    acted: false,
    deferredCommentId: mergeability.status === "clean" ? undefined : outstanding?.id,
    unresolved,
  };
}

/** Check mergeability between head and base, explaining why when it cannot be determined. */
export async function checkConflicts(
  checkout: Checkout,
  { headSha, baseSha, baseRef }: { headSha: string; baseSha: string; baseRef: string },
): Promise<Mergeability> {
  if (!baseSha) {
    return { status: "unknown", reason: `no base commit SHA for ${baseRef}` };
  } else if (!(await checkout.hasCommit(baseSha))) {
    return {
      status: "unknown",
      reason: `base commit ${baseSha.slice(0, 7)} (${baseRef}) is not in the checkout`,
    };
  } else if (!headSha) {
    return { status: "unknown", reason: "no head commit SHA" };
  } else if (!(await checkout.hasCommit(headSha))) {
    return {
      status: "unknown",
      reason: `head commit ${headSha.slice(0, 7)} is not in the checkout`,
    };
  } else if (await checkout.isAncestor(baseSha, headSha)) {
    return { status: "clean" };
  } else if (!(await checkout.mergeBase(headSha, baseSha))) {
    return {
      status: "unknown",
      reason: `no common merge base with ${baseRef} (${baseSha.slice(0, 7)}) in the checkout`,
    };
  }
  const paths = await checkout.conflictingFiles(headSha, baseSha);
  if (paths === undefined) {
    return {
      status: "unknown",
      reason: `could not determine conflicting paths against ${baseRef} (${baseSha.slice(0, 7)})`,
    };
  } else if (paths.length === 0) {
    return { status: "clean" };
  }
  return { status: "conflicting", paths };
}

/**
 * The active conflict-deferral comment if a prior run handed off a merge conflict that hasn't
 * since been resolved by a conflict fix or retired by a summary without a conflict handoff.
 */
export function outstandingConflictDeferral(comments: Comment[]): Comment | undefined {
  const deferrals = new Map<number, Comment>();
  let active: Comment | undefined;
  for (const comment of comments) {
    const marker = readMarker(comment.body);
    if (marker?.kind === "conflict-fix") {
      if (marker.deferred) {
        deferrals.set(comment.id, comment);
        active = comment;
      } else {
        active = undefined;
      }
    } else if (marker?.kind === "summary") {
      const item = Array.isArray(marker.handoff?.items)
        ? marker.handoff.items.find((entry) => entry?.kind === "conflict")
        : undefined;
      active = typeof item?.commentId === "number" ? deferrals.get(item.commentId) : undefined;
    }
  }
  return active;
}

/** Post the conflict-resolution outcome as a top-level pull request comment. */
async function postConflictComment(
  run: Run,
  head: string,
  { answer, commit }: { answer: Answer; commit?: string },
): Promise<void> {
  const label =
    answer.action === "fix"
      ? `resolved merge conflicts in ${commit?.slice(0, 7)}`
      : "merge conflict for the author";
  const marker: Marker = {
    role: "fixer",
    kind: "conflict-fix",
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
