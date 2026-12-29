/** The fixer's round: answering threads, checking and committing fixes. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AgentTimeoutError } from "./agent.ts";
import { CONFIG_FILE, type FolderConfig } from "./config.ts";
import { foldersOf } from "./context.ts";
import { collectDecisions } from "./decisions.ts";
import type { Comment, PullRequest, Thread } from "./forge.ts";
import { commentFingerprint, type FixedComment, PushRejected } from "./git.ts";
import type { Outcome, Run } from "./loop.ts";
import { compose, type Marker } from "./markers.ts";
import { common, guidanceFor, isolatedCheckoutNote, modeText, render } from "./prompts.ts";
import type { Answer, FixTurn } from "./schemas.ts";
import { latestPerson, status } from "./status.ts";
import { decisionText, describe, exchanges, notice, ruled, sameLatest } from "./threads.ts";

/** Keep thread keys stable as the fixer chooses subsets in any order. */
export async function fixRound(
  run: Run,
  pr: PullRequest,
  { round, outcome, threads: initial }: { round: number; outcome: Outcome; threads?: Thread[] },
): Promise<string | undefined> {
  let threads = (initial ?? (await collectDecisions(run, pr)).threads).filter(
    (t) => status(t) === "fix",
  );
  if (round === 1 && outcome.commits.length === 0 && threads.length > 0) {
    const recovery = await recoverMissingReply(run, pr, threads);
    if (recovery.stopped) {
      return recovery.stopped;
    }
    threads = recovery.threads;
  }
  // A partial verification may have posted findings or follow-ups for the next round.
  if (run.nextRound?.length) {
    const nextRound = new Set(run.nextRound);
    threads = threads.filter((thread) => {
      const latest = thread.comments.at(-1);
      return latest === undefined || !nextRound.has(latest.id);
    });
  }
  const pending = new Map<string, Thread>();
  for (const thread of threads) {
    if (exchanges(thread) >= run.config.maxExchanges && !ruled(thread)) {
      await notice(
        run,
        thread,
        "The agents still disagree after several exchanges, so this is yours to decide.",
      );
    } else {
      pending.set(`T${pending.size + 1}`, thread);
    }
  }

  const total = pending.size;
  let deny: string[] | undefined;
  let retryKey: string | undefined;
  while (pending.size) {
    const position = `thread ${total - pending.size + 1} of ${total}`;
    await run.progress.round(round, `fixing ${position}`);
    deny ??= await heavyDeny(run);
    const context = await fixPrompt(run, pr, pending);
    const task = retryKey
      ? `${context}\n\nThe previous turn timed out. Answer only ${retryKey} this turn. All other threads are context only.`
      : context;
    if (!(await admitFix(run))) {
      outcome.paused = `Round ${round}: ${position} still needs an answer.`;
      break;
    }
    const keys = retryKey ? [retryKey] : [...pending.keys()];
    retryKey = undefined;
    let attempted = keys;
    let answer: FixTurn;
    try {
      answer = await run.agents.fix(task, deny, { keys });
      if (answer.action === "fix") {
        attempted = [answer.key ?? keys[0], ...(answer.related ?? []).map((item) => item.key)];
        answer = await checked(run, { answer, deny, keys: attempted });
      } else {
        await run.checkout.discard();
      }
    } catch (error) {
      if (!(error instanceof AgentTimeoutError)) {
        throw error;
      }

      await cleanTimeout(run, {
        position,
        error,
        expectedHead: outcome.commits.at(-1) ?? pr.headSha,
        pr,
      });
      const stale = await refresh(run, pr, pending);
      if (attempted.length > 1) {
        retryKey = attempted.find((key) => pending.has(key));
        continue;
      }
      const thread = pending.get(attempted[0]);
      const minutes = run.config.agentTimeoutMinutes;
      if (thread && !stale.has(attempted[0])) {
        await notice(
          run,
          thread,
          `The fixer timed out after ${minutes} ${minutes === 1 ? "minute" : "minutes"}. I discarded its unfinished changes and left this thread for you. Reply here to ask the fixer to try again.`,
        );
        pending.delete(attempted[0]);
      }
      continue;
    }

    // Never publish part of a shared edit if one of its inputs has changed.
    const answers = [{ ...answer, key: answer.key ?? keys[0] }, ...(answer.related ?? [])];
    const stale = await refresh(run, pr, pending);
    if (answers.some((item) => stale.has(item.key) || !pending.has(item.key))) {
      await run.checkout.discard();
      continue;
    }
    const selected = answers.map((item) => ({
      key: item.key,
      answer: item,
      thread: pending.get(item.key)!,
    }));
    const published = await publishTurn(run, pr, { selected, outcome, round, position });
    if (published.stopped) {
      return published.stopped;
    }
    for (const key of published.done) {
      pending.delete(key);
    }
    if (pending.size) {
      await refresh(run, pr, pending);
    }
  }
  return undefined;
}

async function refresh(
  run: Run,
  pr: PullRequest,
  pending: Map<string, Thread>,
): Promise<Set<string>> {
  const fresh = (await collectDecisions(run, pr)).threads;
  const stale = new Set<string>();
  for (const [key, thread] of pending) {
    const current = fresh.find((t) => t.id === thread.id);
    if (!current || status(current) !== "fix") {
      pending.delete(key);
      stale.add(key);
      continue;
    }
    if (!sameLatest(current, thread.comments.at(-1))) {
      stale.add(key);
    }
    pending.set(key, current);
  }
  return stale;
}

async function fixPrompt(run: Run, pr: PullRequest, pending: Map<string, Thread>) {
  const allSets = await checkSets(run, [
    ...new Set([...pending.values()].map((thread) => thread.path)),
  ]);
  const sections = [];
  for (const [key, thread] of pending) {
    const folders = new Set(foldersOf([thread.path]));
    const sets = allSets.filter((set) => set.folder === "." || folders.has(set.folder));
    const excerpt = await run.checkout.excerpt(thread.path, thread.line);
    sections.push(
      [
        `### ${key} on \`${thread.path}\` line ${thread.line}`,
        `Configured checks for this path: ${checksList(runnable(run, sets))}.`,
        describe(thread),
        "```\n" + excerpt + "\n```",
      ].join("\n\n"),
    );
  }
  return render("fix", {
    ...modeText(run.config),
    common: common(pr, run.config, guidanceFor(run, "fixer")),
    isolatedNote: isolatedCheckoutNote(run.checkout.isolated),
    threads: sections.join("\n\n"),
  });
}

async function cleanTimeout(
  run: Run,
  {
    position,
    error,
    expectedHead,
    pr,
  }: {
    position: string;
    error: AgentTimeoutError;
    expectedHead: string;
    pr: PullRequest;
  },
) {
  run.log(`${position}: ${error.message}; discarding changes`);
  const contained = (await run.checkout.execution.recoverAfterTimeout?.()) !== false;
  await run.checkout.discard();
  if ((await run.checkout.head()) !== expectedHead) {
    throw new Error(`checkout HEAD moved after ${position} timed out`, { cause: error });
  }
  if (!contained) {
    run.log(`${position}: host containment unavailable; isolating checkout before continuing`);
    await run.checkout.isolate(expectedHead, [pr.headSha, pr.baseSha, run.configSha], {
      signal: run.signal,
    });
  }
  if (await run.checkout.dirty()) {
    throw new Error(`checkout still dirty after ${position} timed out`, { cause: error });
  }
}

async function publishTurn(
  run: Run,
  pr: PullRequest,
  {
    selected,
    outcome,
    round,
    position,
  }: {
    selected: { key: string; answer: Answer; thread: Thread }[];
    outcome: Outcome;
    round: number;
    position: string;
  },
): Promise<{ stopped?: string; done: string[] }> {
  const result = await publishFix(run, pr, {
    answer: selected[0].answer,
    outcome,
    comments: selected.flatMap(({ answer, thread }) =>
      answer.action === "fix" ? thread.comments.slice(-1) : [],
    ),
    onPush: (commit) => run.progress.round(round, `pushed fix for ${position}`, commit),
  });
  if ("stopped" in result) {
    return { stopped: result.stopped, done: [] };
  }
  const targets =
    "rejected" in result ? selected.filter(({ answer }) => answer.action === "fix") : selected;
  const done: string[] = [];
  for (const { key, thread, answer } of targets) {
    const current = (await collectDecisions(run, pr)).threads.find((t) => t.id === thread.id);
    if (!current || status(current) !== "fix" || !sameLatest(current, thread.comments.at(-1))) {
      continue;
    }
    if ("rejected" in result) {
      await notice(run, current, result.rejected);
    } else {
      const reply =
        !result.commit && answer.action === "fix"
          ? { ...answer, action: "reply" as const }
          : answer;
      await answerThread(run, { thread: current, answer: reply, commit: result.commit });
    }
    done.push(key);
  }
  return { done };
}

/** Publish a checked fix, optionally validating the commit before pushing. */
export async function publishFix(
  run: Run,
  pr: PullRequest,
  {
    answer,
    outcome,
    comments,
    conflictMerge,
    validate,
    onPush,
  }: {
    answer: Answer;
    outcome: Outcome;
    comments?: Comment[];
    conflictMerge?: readonly [string, string];
    validate?: (commit: string) => Promise<string | undefined>;
    onPush: (commit: string) => Promise<void>;
  },
): Promise<{ answer: Answer; commit?: string } | { rejected: string } | { stopped: string }> {
  if (answer.action !== "fix") {
    return { answer };
  }
  const published = outcome.commits.at(-1) ?? pr.headSha;
  if ((await run.checkout.head()) !== published) {
    await restorePublished(run.checkout, published, "HEAD moving before commit");
    const message =
      "The checkout HEAD moved before Autoreview could commit this fix, so I discarded it.";
    run.log(message);
    return { rejected: message };
  }
  const commit = await run.checkout.commitAll(`${pr.headRef}: ${answer.commit}`, {
    comments,
    conflictMerge,
  });
  if (!commit) {
    return { answer: { action: "reply", body: answer.body, decision: answer.decision } };
  }

  let invalid = await validate?.(commit);
  if (!invalid && !conflictMerge) {
    const parents = await run.checkout.parents(commit);
    if (parents.length !== 1 || parents[0] !== published.toLowerCase()) {
      invalid =
        "The fix commit did not descend directly from the published head, so I discarded it.";
    }
  }
  if (invalid) {
    await restorePublished(run.checkout, published, "rejecting an invalid commit");
    run.log(invalid);
    return { rejected: invalid };
  }

  if (run.push) {
    try {
      if (
        !(await run.checkout.push(pr.headBranch ?? pr.headRef, { commit, expected: published }))
      ) {
        await restorePublished(run.checkout, published, "the remote branch moving");
        return { stopped: `${pr.headRef} moved during the run; review the new head` };
      }
    } catch (error) {
      if (!(error instanceof PushRejected)) {
        throw error;
      }
      // Restore the last published tree in the fixer's checkout, not the host's push workspace.
      await restorePublished(run.checkout, published, "a rejected push");
      run.log(error.message);
      return { rejected: `${error.message} I discarded the unpublished fix.` };
    }
    // Follow the pushed commit before any cancellable checkout call, so a cancellation that lands
    // now still marks it stopped
    await onPush(commit);
  }
  outcome.commits.push(commit);
  if (
    (await run.checkout.head()) !== commit ||
    (await run.checkout.dirty()) ||
    (await run.checkout.merging())
  ) {
    run.log("checkout diverged during publication; restoring to the published commit");
    await restorePublished(run.checkout, commit, "HEAD moving during publication");
  }
  return { answer, commit };
}

/** Restore the checkout to `published` with any in-progress merge aborted and working tree clean. */
async function restorePublished(
  checkout: Run["checkout"],
  published: string,
  reason: string,
): Promise<void> {
  await checkout.discard();
  if ((await checkout.head()) !== published) {
    await checkout.git("checkout", "--quiet", "--detach", published);
    await checkout.discard();
  }
  if (
    (await checkout.head()) !== published ||
    (await checkout.dirty()) ||
    (await checkout.merging())
  ) {
    throw new Error(`Could not restore the checkout after ${reason}.`);
  }
}

/**
 * Recover a reply whose fix commit already landed at `pr.headSha` before any other fixer calls
 * can move the head. Confirms the current head and latest comment still match right before
 * posting; stops the run if the head moved, or returns fresh thread state if comments changed.
 */
async function recoverMissingReply(
  run: Run,
  pr: PullRequest,
  threads: Thread[],
): Promise<{ threads: Thread[]; stopped?: string }> {
  const comments = await run.checkout.fixedComments(pr.headSha);
  for (const fixed of comments) {
    const candidate = threads.find((thread) => matchesFixed(thread, fixed));
    if (!candidate) {
      continue;
    }

    // Confirm the head and latest comment still match immediately before posting.
    const checkoutHead = await run.checkout.head();
    const currentHead = (await run.reviewer.pullRequest(run.number)).headSha;
    if (checkoutHead !== pr.headSha || currentHead !== pr.headSha) {
      return {
        threads: [],
        stopped: `${pr.headRef} moved during the run; review the new head`,
      };
    }
    const fresh = (await collectDecisions(run, pr)).threads;
    const current = fresh.find((thread) => thread.id === candidate.id);
    if (current && status(current) === "fix" && matchesFixed(current, fixed)) {
      await answerThread(run, {
        thread: current,
        commit: pr.headSha,
        answer: {
          action: "fix",
          body: `An earlier run pushed ${pr.headSha.slice(0, 7)} for this thread but stopped before posting its explanation.`,
        },
      });
      threads = fresh.filter((thread) => thread.id !== current.id && status(thread) === "fix");
    } else {
      threads = fresh.filter((thread) => status(thread) === "fix");
    }
  }
  return { threads };
}

function matchesFixed(thread: Thread, fixed: FixedComment): boolean {
  const latest = thread.comments.at(-1);
  return (
    latest !== undefined &&
    latest.id === fixed.id &&
    commentFingerprint(latest.body) === fixed.fingerprint
  );
}

/** Ensure the environment is ready without starting setup or a fix after the admission cutoff. */
export async function admitFix(run: Run): Promise<boolean> {
  if (run.fixCutoff?.aborted) {
    return false;
  }
  await run.prepareEnvironment?.();
  return !run.fixCutoff?.aborted;
}

/**
 * Run the checks on a fix; a failing fix gets one more try in the same session, then is
 * dropped and deferred. The retry may not run the `deny` commands either.
 */
export async function checked(
  run: Run,
  {
    answer,
    deny,
    paths = [],
    keys,
  }: { answer: FixTurn; deny: string[]; paths?: string[]; keys?: string[] },
): Promise<FixTurn> {
  let failure = await failingCheck(run, paths);
  if (!failure) {
    return answer;
  }

  // Retry in the same session with the failure in hand
  run.log("a fix failed the checks; retrying");
  const retry = await run.agents.fix(
    [
      "## Your fix failed the checks",
      "Your changes are still in place. Fix what the checks report, or answer `defer`. Run only the smallest relevant test or reproduction; Autoreview will rerun the checks. Answer with only the JSON object.",
      ...(keys ? [`Return answers for the same threads: ${keys.join(", ")}.`] : []),
      "```",
      failure,
      "```",
    ].join("\n\n"),
    deny,
    keys ? { keys, requireAll: true } : undefined,
  );
  if (retry.action === "fix") {
    failure = await failingCheck(run, paths);
    if (!failure) {
      return retry;
    }
  }

  // Give up on the fix, keeping the evidence for the author
  await run.checkout.discard();
  if (retry.action !== "fix") {
    return retry;
  }
  const body = `I couldn't make a fix that passes the checks, so I've left the code as it was.\n\n\`\`\`\n${failure}\n\`\`\``;
  if (!keys) {
    return { action: "defer", body };
  }
  const failed = [
    retry.key ?? keys[0],
    ...(retry.related ?? []).filter((item) => item.action === "fix").map((item) => item.key),
  ];
  return {
    key: failed[0],
    action: "defer",
    body,
    related: failed.slice(1).map((key) => ({ key, action: "defer", body })),
  };
}

/** A command to run in a folder: `.` for the root's checks. */
export interface Check {
  folder: string;
  command: string;
}

/**
 * One config's checks, from the root (`.`) or a folder's file; `source` is the folder whose file
 * it is in the starting commit.
 */
export type CheckSet = Pick<FolderConfig, "folder" | "checks" | "heavyChecks"> & {
  source?: string;
};

/** The checks some paths answer to: the root's, then each folder file's, shallowest first. */
export async function checkSets(run: Run, paths: string[]): Promise<CheckSet[]> {
  const { checks, heavyChecks } = run.config;
  return [{ folder: ".", checks, heavyChecks }, ...(await run.folders.for(paths))];
}

/**
 * The heavy checks the fixer may not run when the runner can't afford them: the root's and
 * every folder's, since a fix may reach any package, not just the thread's.
 */
export async function heavyDeny(run: Run): Promise<string[]> {
  if (run.heavy) {
    return [];
  }
  const sets = [run.config, ...(await run.folders.all())];
  return [...new Set(sets.flatMap((set) => set.heavyChecks))];
}

/** The checks to run from some sets, with heavy ones only when the runner can afford them. */
export function runnable(run: Run, sets: CheckSet[]): Check[] {
  return sets.flatMap(({ folder, checks, heavyChecks }) =>
    [...checks, ...(run.heavy ? heavyChecks : [])].map((command) => ({
      folder,
      command,
    })),
  );
}

/**
 * The first check that fails, with its output, or undefined when all pass. Only the root's
 * checks and those of the folders the fix changed run, each in its own folder. A folder the
 * fix moved is checked where it went; one whose new place can't be found fails, as does any
 * fix while a folder is gone without its file landing whole elsewhere.
 */
export async function failingCheck(run: Run, extra: string[] = []): Promise<string | undefined> {
  const changed = await run.checkout.changed();
  if (changed.length === 0) {
    return undefined;
  }
  const paths = extra.length > 0 ? [...new Set([...changed, ...extra])] : changed;
  const own = await checkSets(run, paths);
  const stranded = (await run.folders.stranded(paths)).filter(
    ({ folder }) => !own.some((set) => set.folder === folder),
  );
  const sets = [...own, ...stranded];
  for (const set of sets) {
    const checks = runnable(run, [set]);
    const { folder, source } = set;
    if (checks.length > 0 && !existsSync(join(run.checkout.dir, folder))) {
      // A folder that took its file whole is a set of its own, checked there
      const moved = sets.some(
        (other) =>
          other !== set &&
          other.source === source &&
          existsSync(join(run.checkout.dir, other.folder)),
      );
      if (moved) {
        continue;
      }
      const commands = checks.map((check) => check.command).join(", ");
      return `${folder} is gone, and no folder took its ${CONFIG_FILE} unchanged, so its checks (${commands}) couldn't run. Keep the folder, or move it whole with its ${CONFIG_FILE} unchanged.`;
    }
    for (const { command } of checks) {
      const result = await run.checkout.check(command, {
        cwd: folder,
        signal: run.workSignal ?? run.signal,
      });
      if (!result.ok) {
        const where = folder === "." ? "" : `(in ${folder}) `;
        return `$ ${where}${command}\n${result.output}`;
      }
    }
  }
  return undefined;
}

/** Checks as the fixer's prompt lists them, each with its folder unless it runs at the root. */
export function checksList(list: Check[]): string {
  if (list.length === 0) {
    return "(none configured)";
  }
  return list
    .map(({ folder, command }) =>
      folder === "." ? `\`${command}\`` : `\`${command}\` (in \`${folder}\`)`,
    )
    .join(", ");
}

/** Post the fixer's answer in its thread. */
export async function answerThread(
  run: Run,
  { thread, answer, commit }: { thread: Thread; answer: Answer; commit?: string },
): Promise<void> {
  // A deferral goes to the person who last spoke in the thread, if any, by name
  const person = answer.action === "defer" ? latestPerson(thread) : undefined;
  const label = {
    fix: `fixed in ${commit?.slice(0, 7)}`,
    reply: "reply",
    defer: person ? `for @${person.author}` : "for the author",
  }[answer.action];
  const marker: Marker = {
    role: "fixer",
    kind: "answer",
    value: answer.action,
  };
  if (answer.action === "defer") {
    marker.deferred = true;
  }
  let text = person ? `@${person.author} ${answer.body}` : answer.body;
  if (answer.decision) {
    marker.decision = answer.decision;
    text = `${text}\n\n${decisionText(answer.decision)}`;
  }
  const header = `**Autoreview fixer** · ${run.config.fixer.model} · ${label}${answer.decision ? " · decision" : ""}`;
  await run.fixer.reply(run.number, thread, compose(header, text, marker));
}
