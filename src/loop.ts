import { posix } from "node:path";
import type { Usage } from "./agent.ts";
import type { Config } from "./config.ts";
import { contextFor, type Convention } from "./context.ts";
import { collectDecisions } from "./decisions.ts";
import type { Forge, PullRequest, Thread } from "./forge.ts";
import { changedFiles, type Checkout } from "./git.ts";
import { instructionsFor, type Instruction } from "./instructions.ts";
import { fixCi } from "./ci.ts";
import { conflictResolution, fixConflict } from "./conflict.ts";
import { fixRound } from "./fix.ts";
import { folderContext, FolderConfigs } from "./folders.ts";
import { postNotice } from "./notice.ts";
import { Progress } from "./progress.ts";
import { newChanges, recheck, reviewHistory, reviewNew, type NewChanges } from "./review.ts";
import type { FixTurn, Review, TurnScope, Verification } from "./schemas.ts";
import { status, type Status } from "./status.ts";
import { checkpoint, summarise } from "./summary.ts";
import { notice, pullRequestDiff } from "./threads.ts";
import { verifyRound } from "./verify.ts";

export { copilotAgents, covering } from "./agents.ts";
export { status, type Status } from "./status.ts";
export { describe } from "./threads.ts";

/** The three judgements a deliberation asks for, whoever makes them. */
export interface Agents {
  review(task: string): Promise<Review>;
  /** May edit files in the checkout, but not run the `deny` commands. */
  fix(task: string, deny?: string[], scope?: TurnScope): Promise<FixTurn>;
  /** Must give a verdict for every key. */
  verify(task: string, keys: string[]): Promise<Verification>;
}

/** Everything one run needs. */
export interface Deliberation {
  number: number;
  /** Pull request revisions seeded into the prepared checkout, used to revalidate before acting. */
  prepared?: Pick<PullRequest, "headSha" | "baseRef" | "baseSha">;
  /** Optional wake-up reason, such as `"conflict"` when dispatched to resolve merge conflicts. */
  reason?: string;
  /** Additional human logins supplied by the operator, not the PR checkout. */
  decisionMakers?: string[];
  config: Config;
  /** A checkout autoreview owns, at the pull request's head. */
  checkout: Checkout;
  /** The identities each role posts as; the same forge when there's one identity. */
  reviewer: Forge;
  fixer: Forge;
  agents: Agents;
  /** Prepare the project environment once, just before the first agent call. */
  prepareEnvironment?: () => Promise<void>;
  /** Agent calls per model, for the summary. */
  usage: Usage;
  /** Push fixes to the branch; off for dry runs. */
  push: boolean;
  /** Run heavy checks too: the runner can afford them. */
  heavy: boolean;
  /** Deliberate even without a label (as both roles), or on a closed pull request. */
  force: boolean;
  /**
   * The commit whose folder configs apply, such as the pull request's base, so the pull request
   * can't change the checks it's held to. The head the run starts at by default.
   */
  configSha?: string;
  /** Where to watch this run, linked from its commit status. */
  link?: string;
  /** An operator's text, such as who runs autoreview, posted once on a pull request it acts on. */
  notice?: string;
  /** Stops the run when aborted, as when the job is cancelled or times out. */
  signal?: AbortSignal;
  /** Stop admitting new fixes, but finish the current one and verify published answers. */
  fixCutoff?: AbortSignal;
  /** Job cancellation plus the work deadline, for agents, setup and project checks only. */
  workSignal?: AbortSignal;
  /**
   * Once cancelled, how long to wait for the work under way to stop before rejecting, so a push
   * that lands meanwhile still gets the run's ending. No wait by default.
   */
  stopGraceMs?: number;
  log: (message: string) => void;
}

/** Which roles a run plays: the reviewer for one label, the fixer for the other. */
export interface Roles {
  review: boolean;
  fix: boolean;
}

/** A deliberation under way, with the roles its labels ask for. */
export interface Run extends Deliberation {
  authorComments?: string;
  accepted: Set<string>;
  roles: Roles;
  /** Last head covered by review or a completed verification, for a checkpoint. */
  reviewedHead?: string;
  round?: number;
  /** Reviewer comment IDs from a partial verification that wait for the next round. */
  nextRound?: number[];
  /** Findings below the next round's threshold, retained for the summary or checkpoint. */
  advisories: string[];
  /**
   * Convention files in the folders the pull request changes, beyond the configured context:
   * found by name, or listed in a folder's config, each with the folder whose code it's for.
   */
  conventions: Convention[];
  /** `.github/instructions` files whose `applyTo` matches a file the pull request changes. */
  instructions: Instruction[];
  /** Folders' own configs, read from `configSha`, or the head the run started at. */
  folders: FolderConfigs;
  /** The run's commit status, on the pull request's latest commit. */
  progress: Progress;
}

export interface Outcome {
  /** Why the run did nothing, or stopped early. */
  skipped?: string;
  stopped?: string;
  /** Time ran out with work remaining. Unlike a stopped run, earlier pushes still dispatch. */
  paused?: string;
  /** Why an explicit conflict wake-up left a conflict unresolved under a label or config guard. */
  conflictSkipped?: string;
  resolved: number;
  /** Resolved threads settled by a judgement call the author hasn't looked at yet. */
  decided: number;
  deferred: number;
  /** Answered threads left open for whoever opened them to settle. */
  waiting: number;
  commits: string[];
}

/** Run the deliberation on a pull request until every thread is resolved or deferred. */
export async function deliberate(input: Deliberation): Promise<Outcome> {
  const { number, config } = input;
  const outcome: Outcome = {
    resolved: 0,
    decided: 0,
    deferred: 0,
    waiting: 0,
    commits: [],
  };
  const pr = await input.reviewer.pullRequest(number);

  // Only open pull requests that ask for a role; a labelled draft counts, so it can be hardened
  // before people review it
  if (!input.force && pr.state !== "open") {
    return { ...outcome, skipped: "the pull request is closed" };
  }
  const roles = rolesFor(pr, input);
  if (!roles.review && !roles.fix) {
    return {
      ...outcome,
      skipped: `the pull request isn't labelled ${config.reviewLabel} or ${config.fixLabel}`,
    };
  }

  // The fixer needs a branch to push to, and container setup needs a branch of this repository
  if (roles.fix && input.push && !pr.headBranch) {
    return {
      ...outcome,
      skipped: "fixes can't be pushed: the head isn't a branch of this repository",
    };
  }
  if (input.prepareEnvironment && !pr.headBranch) {
    return {
      ...outcome,
      skipped:
        "the project environment can't be prepared: the head isn't a branch of this repository",
    };
  }
  if (config.waitForStack) {
    const parent = await input.reviewer.stackParent(pr);
    if (parent !== undefined) {
      return { ...outcome, skipped: `waiting for #${parent} to merge` };
    }
  }

  // Show the run as pending on the head until it ends, however it ends. Anchor on the prepared
  // head so a revision-mismatch stop marks the prepared commit without overwriting a newer head.
  const progress = new Progress({
    forge: roles.review ? input.reviewer : input.fixer,
    sha: input.prepared?.headSha ?? pr.headSha,
    url: input.link,
    log: input.log,
  });

  // Cancellation can come at any point, so race it against setup as well as the rounds,
  // and stop the abandoned rounds at their next call to the forge, checkout or agents
  const { signal } = input;
  const prepareEnvironment = memoizedSetup(input);
  const run = {
    ...input,
    accepted: new Set<string>(),
    prepareEnvironment,
    reviewer: until(input.reviewer, signal),
    fixer: until(input.fixer, signal),
    checkout: until(input.checkout, signal),
    agents: until(onDemandAgents(input.agents, prepareEnvironment), input.workSignal ?? signal),
    roles,
    progress,
  };
  const work = deliberateFrom(run, pr, outcome);
  try {
    const result = await Promise.race([work, aborted(signal)]);
    if (result.stopped) {
      await progress.failed(`Stopped: ${result.stopped}`);
    } else if (result.paused) {
      await progress.working(
        run.fixCutoff?.aborted || run.workSignal?.aborted
          ? "Paused: time budget reached; rerun to resume"
          : "Paused: new thread activity arrived; rerun to resume",
      );
    } else {
      await progress.done(result.deferred > 0 ? "failure" : "success", describeOutcome(result));
    }
    return result;
  } catch (error) {
    const ending = signal?.aborted ? "Stopped" : "Failed";
    await progress.failed(`${ending}: ${(error as Error).message}`);
    if (signal?.aborted) {
      await settled(work, input.stopGraceMs ?? 0);
    }
    throw error;
  }
}

/** Check the checkout and gather conventions, then deliberate in rounds. */
async function deliberateFrom(
  setUp: Omit<Run, "conventions" | "instructions" | "folders" | "advisories">,
  pr: PullRequest,
  outcome: Outcome,
): Promise<Outcome> {
  const { number, config, checkout, roles, progress } = setUp;
  const mismatch = await preparedMismatch(setUp.prepared, pr, checkout);
  if (mismatch) {
    return { ...outcome, stopped: mismatch };
  }
  if (setUp.notice) {
    await postNotice(setUp.reviewer, number, setUp.notice);
  }
  await progress.working(roles.review ? "Reviewing" : "Answering threads");
  if ((await checkout.head()) !== pr.headSha || (await checkout.dirty())) {
    throw new Error(`the checkout must be clean at the pull request's head ${pr.headSha}`);
  }

  // Add convention files found in, or listed by, the folders the pull request changes, and the
  // instruction files whose patterns match its files
  const changed = changedFiles(await pullRequestDiff(setUp, pr));
  const folders = new FolderConfigs(checkout, setUp.configSha ?? pr.headSha, pr.headSha);
  const found = await contextFor({ dir: checkout.dir, context: config.context, changed });
  const conventions = folderContext(
    await folders.for(changed),
    config.context,
    found.map((path) => ({ path, folder: posix.dirname(path) })),
  );
  const instructions = await instructionsFor({ dir: checkout.dir, changed });
  const run: Run = { ...setUp, conventions, instructions, folders, advisories: [] };
  try {
    return await deliberateRounds(run, pr, outcome);
  } catch (error) {
    run.signal?.throwIfAborted();
    if (!run.workSignal?.aborted || error !== run.workSignal.reason) {
      throw error;
    }
    // Don't race guest processes or detached host work while discarding unpublished edits.
    if (checkout.dispose) {
      await checkout.dispose();
    } else {
      if (checkout.execution.close) {
        await checkout.execution.close();
      } else {
        await checkout.execution.recoverAfterTimeout?.();
      }
      await checkout.discard();
      if (
        (await checkout.head()) !== (outcome.commits.at(-1) ?? pr.headSha) ||
        (await checkout.dirty())
      ) {
        throw new Error("Could not restore the checkout after the work deadline.", {
          cause: error,
        });
      }
    }
    outcome.paused = "The unfinished turn was discarded. Earlier pushes stand.";
    return checkpoint(run, pr, outcome);
  }
}

/** Revalidate the checkout's prepared revisions against the freshly fetched PR before acting. */
async function preparedMismatch(
  prepared: Deliberation["prepared"],
  pr: PullRequest,
  checkout: Checkout,
): Promise<string | undefined> {
  if (!prepared) {
    return undefined;
  } else if (pr.headSha !== prepared.headSha) {
    return `${pr.headRef} moved during checkout preparation; review the new head`;
  } else if (pr.baseRef !== prepared.baseRef) {
    return `target branch changed from ${prepared.baseRef} to ${pr.baseRef} during checkout preparation; rerun on the new target`;
  } else if (pr.baseSha !== prepared.baseSha && !(await checkout.hasCommit(pr.baseSha))) {
    return `${pr.baseRef} moved during checkout preparation; rerun on the new base`;
  }
  return undefined;
}

/** Run environment setup at most once, enforcing stop and work deadlines around it. */
function memoizedSetup({
  prepareEnvironment,
  signal,
  workSignal,
}: Deliberation): (() => Promise<void>) | undefined {
  if (!prepareEnvironment) {
    return undefined;
  }
  let ready: Promise<void> | undefined;
  return async () => {
    signal?.throwIfAborted();
    workSignal?.throwIfAborted();
    ready ??= prepareEnvironment();
    await ready;
    signal?.throwIfAborted();
    workSignal?.throwIfAborted();
  };
}

/** A previously reviewed head may still need a thread answer, verification or CI repair. */
function onDemandAgents(agents: Agents, prepare?: () => Promise<void>): Agents {
  if (!prepare) {
    return agents;
  }

  // Checks follow a fixer call, so no other path needs to start the container.
  const afterSetup = async <T>(call: () => Promise<T>) => {
    await prepare();
    return call();
  };
  return {
    review: (task) => afterSetup(() => agents.review(task)),
    fix: (task, deny, scope) => afterSetup(() => agents.fix(task, deny, scope)),
    verify: (task, keys) => afterSetup(() => agents.verify(task, keys)),
  };
}

/** Rejects with the signal's reason once it's aborted; never settles without a signal. */
function aborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
    }
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** Wait for work to finish, however it ends, but no longer than a time limit. */
async function settled(work: Promise<unknown>, limitMs: number): Promise<void> {
  if (limitMs <= 0) {
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, limitMs)));
  await Promise.race([work.then(nothing, nothing), limit]);
  clearTimeout(timer);
}

function nothing(): void {}

/**
 * The same object, but its methods throw the signal's reason once it's aborted, so work
 * abandoned on cancellation makes no further calls. A call already under way finishes.
 */
function until<T extends object>(target: T, signal: AbortSignal | undefined): T {
  if (!signal) {
    return target;
  }
  return new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key, object);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]) => {
        signal.throwIfAborted();
        return value.apply(object, args);
      };
    },
  });
}

/** Resolve merge conflicts if present, then review, fix and verify in rounds, then summarise. */
async function deliberateRounds(run: Run, pr: PullRequest, outcome: Outcome): Promise<Outcome> {
  const { number, checkout, roles } = run;

  // Resolve merge conflicts against the base branch first so the merge commit is reviewed
  // in the same run rather than leaving the pull request unmergeable.
  const conflict = await fixConflict(run, pr, outcome);
  if (conflict.unresolved) {
    outcome.conflictSkipped = conflict.unresolved;
  }
  if (conflict.stopped) {
    return { ...outcome, stopped: conflict.stopped };
  } else if (outcome.paused) {
    return checkpoint(run, pr, outcome);
  } else if (conflict.deferred) {
    const { settled, threads } = await collectDecisions(run, pr);
    await summarise(run, pr, {
      outcome,
      threads,
      idle: !conflict.acted && !settled,
      reviewed: false,
      conflictDeferral: conflict.deferredCommentId ?? true,
    });
    return outcome;
  }
  if (conflict.commit) {
    pr = { ...pr, headSha: conflict.commit };
    await refreshGuidance(run, pr, conflict.resolution?.paths);
  }

  // Recheck what the author's new commits settle, and review them
  const comments = await run.reviewer.comments(number);
  let { settled, threads } = await collectDecisions(run, pr, { comments });
  const refresh = async (): Promise<void> => {
    const latest = await collectDecisions(run, pr);
    settled ||= latest.settled;
    threads = latest.threads;
  };
  const { previous, resume, reviewUnverified } = await reviewHistory(run, pr, comments);
  if (roles.review && resume) {
    run.reviewedHead = resume.reviewedHead;
    run.round = resume.round;
    run.nextRound = resume.nextRound;
  }
  let changes: NewChanges | undefined;
  if (roles.review) {
    if (reviewUnverified && resume?.reviewedHead) {
      const diff = await checkout.diff(resume.reviewedHead, pr.headSha);
      if (diff.trim() !== "") {
        changes = {
          last: resume.reviewedHead,
          range: `${resume.reviewedHead}..HEAD`,
          diff,
          recheck: false,
        };
      }
    } else if (!resume?.reviewedHead) {
      let resolution = conflict.resolution;
      const lastReviewed = previous?.kind === "checkpoint" ? previous.reviewedHead : previous?.head;
      if (!resolution && !(previous?.baseRef === pr.baseRef && lastReviewed === pr.headSha)) {
        resolution = await conflictResolution(checkout, pr.headSha);
        if (resolution) {
          await refreshGuidance(run, pr, resolution.paths);
        }
      }
      changes = await newChanges(run, pr, { previous, resolution });
    }
  }
  if (changes?.recheck) {
    await recheck(run, pr, {
      last: changes.last,
      range: changes.range,
      diff: changes.diff,
      threads,
    });
    await refresh();
  }
  const unverifiedRound = reviewUnverified ? (resume?.round ?? 1) : undefined;
  const reviewed = changes
    ? await reviewNew(run, pr, {
        ...changes,
        round: unverifiedRound !== undefined ? unverifiedRound + 1 : 1,
        roundChanges: unverifiedRound !== undefined,
      })
    : false;
  if (reviewed) {
    await refresh();
  }
  if (roles.review) {
    run.reviewedHead = reviewUnverified ? pr.headSha : (resume?.reviewedHead ?? pr.headSha);
    if (unverifiedRound !== undefined && !hasRoundWork(run, threads)) {
      run.round = unverifiedRound + 1;
      run.nextRound = undefined;
    }
  }

  // Deliberate in rounds, then check CI on the published head. If late thread activity arrives
  // during CI repair, run one bounded follow-up pass within the remaining round allowance and
  // recheck CI if it pushes again.
  let rounds = 0;
  let ciActed = false;
  let beforeCi = { ...pr, headSha: run.progress.head };
  for (let pass = 0; pass < 2; pass++) {
    const headBeforeRounds = run.progress.head;
    const roundResult = await runRounds(run, pr, { outcome, threads });
    if (roundResult.stopped) {
      return { ...outcome, stopped: roundResult.stopped };
    } else if (outcome.paused) {
      return checkpoint(run, pr, outcome);
    }
    rounds += roundResult.rounds;

    // Thread fixes may have superseded the checks on the starting or previous head.
    if (pass === 0 || run.progress.head !== headBeforeRounds) {
      const nextBeforeCi = { ...pr, headSha: run.progress.head };
      const ci = await fixCi(run, nextBeforeCi, outcome);
      if (ci.stopped) {
        return { ...outcome, stopped: ci.stopped };
      } else if (outcome.paused) {
        return checkpoint(run, pr, outcome);
      }
      if (pass === 0 || ci.acted) {
        beforeCi = nextBeforeCi;
      }
      ciActed ||= ci.acted;
    }

    await refresh();
    if (!threads.some((t) => hasMove(run, status(t)))) {
      break;
    }
    if (pass === 1 || roundResult.nextRound > run.config.maxRounds) {
      outcome.paused = "New thread activity arrived before summarising.";
      return checkpoint(run, pr, outcome);
    }
    run.round = roundResult.nextRound;
  }

  // Idle runs still need the current verdict, unless a previous run stopped before summarising.
  await summarise(run, beforeCi, {
    outcome,
    threads,
    idle: !conflict.acted && !reviewed && rounds === 0 && !ciActed && !resume && !settled,
    conflictDeferral: conflict.deferredCommentId,
  });
  if (conflict.unresolved && outcome.skipped === "nothing new to review or answer") {
    outcome.skipped = conflict.unresolved;
  }
  return outcome;
}

/** Run fix/verify rounds until no role has a move or the round cap defers what remains. */
async function runRounds(
  run: Run,
  pr: PullRequest,
  { outcome, threads }: { outcome: Outcome; threads: Thread[] },
): Promise<{ rounds: number; nextRound: number; stopped?: string }> {
  const { config, checkout, roles } = run;
  let rounds = 0;
  let nextRound = run.round ?? 1;
  for (let round = nextRound; round <= config.maxRounds; round++) {
    const waiting = threads.filter((t) => hasMove(run, status(t)));
    if (waiting.length === 0) {
      break;
    }
    const open = `${waiting.length} open thread${waiting.length === 1 ? "" : "s"}`;
    await run.progress.round(round, open);
    run.round = round;
    rounds++;

    // The fixer answers, then the reviewer judges the answers
    const start = run.reviewedHead ?? (await checkout.head());
    if (roles.fix) {
      const stopped = await fixRound(run, pr, { round, outcome, threads });
      if (stopped) {
        return { rounds, nextRound, stopped };
      }
    }
    if (roles.review) {
      await verifyRound(run, pr, {
        round,
        start,
        partial: Boolean(outcome.paused),
        threads: roles.fix ? undefined : threads,
      });
      run.reviewedHead = await checkout.head();
    }
    if (outcome.paused) {
      return { rounds, nextRound };
    }
    nextRound = round + 1;
    run.round = nextRound;
    run.nextRound = undefined;
    threads = (await collectDecisions(run, pr)).threads;
  }

  // Threads still open at the round cap go to the author before CI repair, so pausing at CI
  // doesn't carry a capped round over to new outside reviews.
  if (nextRound > config.maxRounds) {
    for (const thread of threads) {
      if (hasMove(run, status(thread))) {
        await notice(
          run,
          thread,
          `Still unsettled after ${config.maxRounds} rounds, so this is yours to decide.`,
        );
      }
    }
  }
  run.round = undefined;
  run.nextRound = undefined;
  return { rounds, nextRound };
}

/** Reload folder context and instructions after the checkout moves or recovers conflict paths. */
async function refreshGuidance(
  run: Run,
  pr: PullRequest,
  extraPaths: string[] = [],
): Promise<void> {
  const changed = [...new Set([...changedFiles(await pullRequestDiff(run, pr)), ...extraPaths])];
  const found = await contextFor({
    dir: run.checkout.dir,
    context: run.config.context,
    changed,
  });
  run.conventions = folderContext(
    await run.folders.for(changed),
    run.config.context,
    found.map((path) => ({ path, folder: posix.dirname(path) })),
  );
  run.instructions = await instructionsFor({ dir: run.checkout.dir, changed });
}

/** One line on how a run ended, for its commit status. */
function describeOutcome(outcome: Outcome): string {
  const conflictNote = outcome.conflictSkipped ? `; ${outcome.conflictSkipped}` : "";
  if (outcome.skipped) {
    if (outcome.deferred > 0) {
      return `No new review: ${outcome.deferred} still for the author${conflictNote}`;
    } else if (outcome.skipped === "nothing new to review or answer") {
      return "Nothing new to review or answer";
    }
    return `Skipped: ${outcome.skipped}`;
  }
  const decided = outcome.decided > 0 ? ` (${outcome.decided} decided for you to review)` : "";
  return `Done: ${outcome.resolved} resolved${decided}, ${outcome.deferred} for the author${conflictNote}`;
}

/** The roles a pull request's labels ask for; forcing one with neither plays both. */
function rolesFor(pr: PullRequest, { config, force }: Deliberation): Roles {
  const roles = {
    review: pr.labels.includes(config.reviewLabel),
    fix: pr.labels.includes(config.fixLabel),
  };
  if (force && !roles.review && !roles.fix) {
    return { review: true, fix: true };
  }
  return roles;
}

/** Whether a role this run plays has a move to make in a thread. */
function hasMove(run: Run, state: Status): boolean {
  return (run.roles.fix && state === "fix") || (run.roles.review && state === "verify");
}

/** Whether the current round still has open threads outside `run.nextRound`. */
function hasRoundWork(run: Run, threads: Thread[]): boolean {
  const next = new Set(run.nextRound);
  return threads.some((thread) => {
    const state = status(thread);
    if (!hasMove(run, state)) {
      return false;
    }
    if (state !== "fix") {
      return true;
    }
    const latest = thread.comments.at(-1);
    return latest === undefined || !next.has(latest.id);
  });
}
