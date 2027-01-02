/** The reviewer's passes: rechecking deferrals against new commits, and reviewing them. */
import type { ConflictResolution } from "./conflict.ts";
import { collectDecisions } from "./decisions.ts";
import { diffStats, formatDiff } from "./diff.ts";
import {
  DiffTooLargeError,
  type Comment,
  type NewComment,
  type PullRequest,
  type Thread,
} from "./forge.ts";
import { changedFiles, diffLines } from "./git.ts";
import type { Run } from "./loop.ts";
import { compose, readMarker, type Marker } from "./markers.ts";
import { common, guidanceFor, modeText, render } from "./prompts.ts";
import type { Finding } from "./schemas.ts";
import { opener, status } from "./status.ts";
import {
  closedEarly,
  describe,
  DIFF_LIMIT,
  forAuthor,
  pullRequestDiff,
  sameLatest,
  tidy,
} from "./threads.ts";

const MAX_FINDINGS = 10;
const CONFLICT_DIFF_LIMIT = DIFF_LIMIT / 2;

/** Conflict-resolution diffs against both merge parents so review inspects both sides. */
export interface ConflictDiff {
  /** The pull request head before the merge commit. */
  from: string;
  /** The base branch commit merged into `from`. */
  base: string;
  /** Paths that conflicted when merging `base` into `from`. */
  paths: string[];
  /** Conflicted paths relative to `from` (catches dropped PR changes when taking base). */
  againstHead: string;
  /** Conflicted paths relative to `base` (catches dropped base changes when taking PR). */
  againstBase: string;
}

export interface NewChanges {
  last?: string;
  /** Git revision range that produced `diff`, such as `<last>..HEAD` or `<base>...HEAD`. */
  range: string;
  diff: string;
  recheck: boolean;
  conflict?: ConflictDiff;
}

/** Resume the same round only on the exact branch and head we paused on. */
export async function reviewHistory(
  run: Run,
  pr: PullRequest,
  comments: Comment[],
): Promise<{ previous?: Marker; resume?: Marker; reviewUnverified?: boolean }> {
  const markers = comments.map((c) => readMarker(c.body));
  const previous = markers.findLast(
    (m) =>
      m?.role === "reviewer" &&
      (m.kind === "review" || m.kind === "summary" || (m.kind === "checkpoint" && m.reviewedHead)),
  );
  const last = markers.findLast(
    (m) => m?.kind === "checkpoint" || m?.kind === "summary" || m?.kind === "review",
  );
  if (last?.kind !== "checkpoint" || last.head !== pr.headSha || last.baseRef !== pr.baseRef) {
    return { previous };
  }
  if (last.role !== "reviewer" || !run.roles.review) {
    return {
      previous,
      resume: { ...last, reviewedHead: undefined, round: undefined, nextRound: undefined },
    };
  }

  const round = last.round;
  if (
    (round !== undefined &&
      (!Number.isSafeInteger(round) || round < 1 || round > run.config.maxRounds)) ||
    (last.nextRound !== undefined &&
      (!Array.isArray(last.nextRound) ||
        !last.nextRound.every((id) => typeof id === "number" && Number.isSafeInteger(id))))
  ) {
    return { previous };
  }

  // An interrupted verification must see the original fix diff. If those answers are
  // no longer awaiting a verdict, review the unverified commits while keeping the round.
  const start = last.reviewedHead;
  if (start && start !== pr.headSha) {
    if (!/^[0-9a-f]{40,64}$/.test(start) || !(await run.checkout.hasCommit(start))) {
      return { previous };
    }
    const threads = await run.reviewer.threads(run.number);
    if (!threads.some((thread) => status(thread) === "verify")) {
      return { previous, resume: last, reviewUnverified: true };
    }
  }
  return { previous, resume: last };
}

/** Changes since the last run, or the whole pull request on the first; undefined when none. */
export async function newChanges(
  run: Run,
  pr: PullRequest,
  {
    previous,
    resolution,
  }: {
    previous?: Marker;
    resolution?: ConflictResolution;
  } = {},
): Promise<NewChanges | undefined> {
  const last = previous?.kind === "checkpoint" ? previous.reviewedHead : previous?.head;
  const sameBase = previous?.baseRef === pr.baseRef;
  if (sameBase && last === pr.headSha) {
    run.log("no new commits to review");
    return undefined;
  }

  const conflict: ConflictDiff | undefined = resolution
    ? {
        from: resolution.from,
        base: resolution.base,
        paths: resolution.paths,
        againstHead: await run.checkout.diff(resolution.from, pr.headSha, resolution.paths),
        againstBase: await run.checkout.diff(resolution.base, pr.headSha, resolution.paths),
      }
    : undefined;
  const conflictFallback = conflict
    ? conflict.againstHead.trim() !== ""
      ? { diff: conflict.againstHead, range: `${conflict.from}..HEAD` }
      : { diff: conflict.againstBase, range: `${conflict.base}..HEAD` }
    : undefined;

  // Since the last run, only the new commits, in files the pull request changes (so a merge
  // from the base isn't reviewed as its own), plus any paths resolved in a merge conflict;
  // everything if history was rewritten
  const whole = await pullRequestDiff(run, pr);
  // A restack can leave the old head readable but no longer in the branch's history.
  if (sameBase && last && /^[0-9a-f]{40,64}$/.test(last)) {
    const files = [...new Set([...changedFiles(whole), ...(resolution?.paths ?? [])])];
    if (files.length === 0) {
      return undefined;
    }
    try {
      await run.checkout.git("merge-base", "--is-ancestor", last, pr.headSha);
      const diff = await run.checkout.diff(last, pr.headSha, files);
      if (diff.trim() !== "") {
        return { last, range: `${last}..HEAD`, diff, recheck: true, conflict };
      }
      // A conflict resolution that kept the PR side verbatim has an empty diff from `last`,
      // so fall back to its diff against the base to ensure the resolution is still reviewed.
      if (conflict && conflictFallback && conflictFallback.diff.trim() !== "") {
        return {
          last,
          range: conflictFallback.range,
          diff: conflictFallback.diff,
          recheck: false,
          conflict,
        };
      }
      return undefined;
    } catch {
      run.log("couldn't diff from the previous review; reviewing the whole pull request");
    }
  }
  if (whole.trim() !== "") {
    return {
      range: `${pr.baseSha}...HEAD`,
      diff: whole,
      recheck: !!last && last !== pr.headSha,
      conflict,
    };
  }
  if (conflict && conflictFallback && conflictFallback.diff.trim() !== "") {
    return {
      range: conflictFallback.range,
      diff: conflictFallback.diff,
      recheck: !!last && last !== pr.headSha,
      conflict,
    };
  }
  return undefined;
}

/**
 * Ask the reviewer whether the author's new commits settle any thread left to them, and
 * resolve those. Agents never reopen a deferral; only the author's changes can settle one.
 * Without the fixer, every open finding is the author's, and a finding someone else resolved
 * is rechecked too, and reopened if it isn't settled.
 */
export async function recheck(
  run: Run,
  pr: PullRequest,
  {
    last,
    range,
    diff,
    threads: initial,
  }: { last?: string; range?: string; diff: string; threads?: Thread[] },
): Promise<void> {
  const threads = initial ?? (await collectDecisions(run, pr)).threads;
  const closed = threads.filter((t) => closedEarly(run, t) && !reopening(t, pr.headSha));

  // A reopening cut short after its reason was posted, with no commits since, only needs the
  // thread reopened; after new commits it's rechecked like any other
  for (const thread of threads.filter((t) => closedEarly(run, t) && reopening(t, pr.headSha))) {
    await run.reviewer.reopen(thread);
  }
  const deferred = [...threads.filter((t) => forAuthor(run, t)), ...closed];
  if (deferred.length === 0) {
    return;
  }
  run.log(
    `rechecking ${deferred.length} threads left to the author, ${closed.length} closed early`,
  );

  // Ask for a verdict on each, with the new commits
  const baseSha = last ?? pr.baseSha;
  const diffRange = range ?? (last ? `${last}..HEAD` : `${pr.baseSha}...HEAD`);
  const task = render("recheck", {
    common: common(pr, run.config, guidanceFor(run, "reviewer")),
    threads: deferred
      .map(
        (thread) =>
          `### ${thread.key}\n\n${closed.includes(thread) ? CLOSED : ""}${describe(thread)}`,
      )
      .join("\n\n"),
    baseSha,
    changes: formatDiff(diff, { limit: DIFF_LIMIT, range: diffRange }),
  });
  const verification = await run.agents.verify(
    task,
    deferred.map((t) => t.key),
  );
  await tidy(run);

  // Reconcile before posting verdicts or reopening in case an author decision arrived during recheck
  const latest = (await collectDecisions(run, pr)).threads;

  // Resolve what's settled; anything else stays with the author, unremarked unless reopened
  for (const { key, verdict, body } of verification.threads) {
    const thread = deferred.find((t) => t.key === key);
    const current = thread && latest.find((t) => t.id === thread.id);
    if (!thread || !current || !sameLatest(current, thread.comments.at(-1))) {
      continue;
    }
    const stillClosed = closed.includes(thread) && closedEarly(run, current);
    const stillWaiting = !closed.includes(thread) && forAuthor(run, current);
    if (!stillClosed && !stillWaiting) {
      continue;
    }
    if (verdict !== "resolved") {
      if (stillClosed) {
        await reopen(run, current, { reason: body, head: pr.headSha });
      }
      continue;
    }
    const marker: Marker = { role: "reviewer", kind: "verdict", value: "resolved" };
    await run.reviewer.reply(
      run.number,
      current,
      compose(`**Autoreview reviewer** · ${run.config.reviewer.model} · resolved`, body, marker),
    );
    if (!current.resolved && opener(current) !== "person") {
      await run.reviewer.resolve(current);
    }
  }
}

const CLOSED =
  "**Resolved by someone else before the reviewer agreed.** Judge the current code, not only the changes below.\n\n";

/**
 * Reopen a thread someone closed before it was settled, saying why. The reason goes first, so
 * a run that stops between the two leaves it on record, with the head it judged, and the next
 * run on that head finishes reopening.
 */
async function reopen(
  run: Run,
  thread: Thread,
  { reason, head }: { reason: string; head: string },
): Promise<void> {
  const marker: Marker = { role: "reviewer", kind: "verdict", value: "follow-up", head };
  await run.reviewer.reply(
    run.number,
    thread,
    compose(`**Autoreview reviewer** · ${run.config.reviewer.model} · reopened`, reason, marker),
  );
  await run.reviewer.reopen(thread);
}

/** Whether a closed thread's latest comment is the reviewer's reason for reopening it at `head`. */
function reopening(thread: Thread, head: string): boolean {
  const last = readMarker(thread.comments.at(-1)?.body ?? "");
  return (
    last?.role === "reviewer" &&
    last.kind === "verdict" &&
    last.value === "follow-up" &&
    last.head === head
  );
}

/** Review the changes since the last run, or the whole pull request on the first. */
export async function reviewNew(
  run: Run,
  pr: PullRequest,
  {
    last,
    range,
    diff,
    conflict,
    head = pr.headSha,
    round = 1,
    roundChanges = false,
    holdForNextRound = roundChanges,
  }: {
    last?: string;
    range?: string;
    diff: string;
    conflict?: ConflictDiff;
    head?: string;
    round?: number;
    roundChanges?: boolean;
    holdForNextRound?: boolean;
  },
): Promise<boolean> {
  run.log(last ? `reviewing commits since ${last.slice(0, 7)}` : "reviewing the pull request");

  // Ask the reviewer, then discard anything it changed by mistake
  const displayRange = range ?? `${last ?? pr.baseSha}${roundChanges || last ? ".." : "..."}HEAD`;
  const task = render("review", {
    ...modeText(run.config),
    common: common(pr, run.config, guidanceFor(run, "reviewer")),
    baseSha: last ?? pr.baseSha,
    maxFindings: MAX_FINDINGS,
    conflict: conflictSection(pr, conflict),
    diff: formatDiff(diff, {
      limit: DIFF_LIMIT,
      range: displayRange,
    }),
  });
  const review = await run.agents.review(task);
  await tidy(run);

  // Post findings as threads, then the summary that records what was reviewed
  const findings = review.findings.slice(0, MAX_FINDINGS);
  const diffRange = displayRange.replace(/(\.\.\.?)HEAD$/, `$1${head}`);
  const sources: DiffSource[] = conflict
    ? [
        { diff, range: diffRange },
        { diff: conflict.againstHead, range: `${conflict.from}..${head}` },
        { diff: conflict.againstBase, range: `${conflict.base}..${head}` },
      ]
    : [{ diff, range: diffRange }];
  const anchors = await diffAnchors(run, { findings, sources, context: !roundChanges });
  const { notes, unshown } = await postFindings(run, head, {
    findings,
    anchors,
    round,
    holdForNextRound,
  });
  const reported = roundChanges ? unshown : notes;
  if (roundChanges && notes.length > unshown.length) {
    run.log(`dropped ${notes.length - unshown.length} findings outside this round's changes`);
  }
  const text = [
    review.summary,
    ...(reported.length ? ["Outside the diff, for the author:", ...reported] : []),
  ].join("\n\n");
  await run.reviewer.comment(
    run.number,
    compose(`**Autoreview reviewer** · ${run.config.reviewer.model}`, text, {
      role: "reviewer",
      kind: "review",
      head: run.push ? head : pr.headSha,
      baseRef: pr.baseRef,
    }),
  );
  return true;
}

/**
 * Anchor findings to the commit reviewed, which may have advanced since the run started.
 * Return notes for findings we can't post inline, and separately flag those on lines
 * the reviewed diff shows but the pull request's doesn't.
 */
export async function postFindings(
  run: Run,
  commit: string,
  {
    findings,
    anchors,
    round = 1,
    holdForNextRound = false,
  }: {
    findings: Finding[];
    anchors: Map<string, Set<number>>;
    round?: number;
    holdForNextRound?: boolean;
  },
): Promise<{ notes: string[]; unshown: string[]; posted: number }> {
  // Lines our findings already sit on; GitHub numbers further threads on a line `#2`, and so on
  const existing = findings.length > 0 ? await run.reviewer.threads(run.number) : [];
  const ours = existing.filter((t) => opener(t) === "ours");
  const taken = new Set(ours.map((t) => t.key.replace(/#\d+$/, "")));

  // A review comment can only sit on a line the pull request's own diff shows, which lines
  // that only a merge from the base changed aren't, though the diff being reviewed may show them
  let shown = new Map<string, Set<number>>();
  if (findings.length > 0) {
    try {
      shown = diffLines(await run.reviewer.diff(run.number));
    } catch (error) {
      if (!(error instanceof DiffTooLargeError)) {
        throw error;
      }
      run.log("forge diff is too large; posting findings in the summary instead of inline");
    }
  }
  const comments: NewComment[] = [];
  const notes: string[] = [];
  const unshown: string[] = [];
  let posted = 0;
  for (const finding of findings) {
    // Anchor on a line both diffs show that we haven't raised anything on yet
    const key = `${finding.path}:+${finding.line}`;
    const inDiff = anchors.get(finding.path)?.has(finding.line) ?? false;
    const note = `- \`${finding.path}:${finding.line}\` (${finding.severity}): ${finding.body}`;
    if (!inDiff) {
      notes.push(note);
      continue;
    }
    // Only new findings are filtered. Existing answers and follow-ups always get verdicts.
    if (
      (round >= 2 && finding.severity === "nit") ||
      (round >= 3 && finding.severity === "minor")
    ) {
      run.advisories.push(note);
      continue;
    }
    const inPr = shown.get(finding.path)?.has(finding.line) ?? false;
    if (!inPr || taken.has(key)) {
      notes.push(note);
      if (!inPr && !taken.has(key)) {
        unshown.push(note);
      }
      continue;
    }
    taken.add(key);

    // In blocking mode, findings for the author are deferred from the start
    const forAuthor = finding.forAuthor && run.config.defer === "blocking";
    const marker: Marker = { role: "reviewer", kind: "finding", value: finding.severity };
    if (forAuthor) {
      marker.deferred = true;
    } else {
      posted++;
    }
    const label = forAuthor ? `${finding.severity} · for the author` : finding.severity;
    const header = `**Autoreview reviewer** · ${run.config.reviewer.model} · ${label}`;
    comments.push({
      path: finding.path,
      line: finding.line,
      body: compose(header, finding.body, marker),
    });
  }
  if (comments.length > 0) {
    await run.reviewer.review(run.number, {
      body: "🤖 **Autoreview reviewer** · review comments",
      commit,
      comments,
    });
  }
  if (holdForNextRound && posted > 0) {
    await holdNextRound(
      run,
      new Set(existing.flatMap((thread) => thread.comments.map((comment) => comment.id))),
    );
  }
  return { notes, unshown, posted };
}

/** Record newly posted reviewer comments that belong to the next round. */
export async function holdNextRound(run: Run, before: ReadonlySet<number>): Promise<void> {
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

/** Render the conflict-resolution section for the review prompt, or empty when none. */
function conflictSection(pr: PullRequest, conflict?: ConflictDiff): string {
  if (!conflict) {
    return "";
  }
  const paths = conflict.paths.map((path) => `- \`${path}\``).join("\n");
  const againstHead = conflict.againstHead.trim()
    ? formatDiff(conflict.againstHead, {
        limit: CONFLICT_DIFF_LIMIT,
        range: `${conflict.from}..HEAD`,
      })
    : "No differences (matches the pre-merge head on these paths).";
  const againstBase = conflict.againstBase.trim()
    ? formatDiff(conflict.againstBase, {
        limit: CONFLICT_DIFF_LIMIT,
        range: `${conflict.base}..HEAD`,
      })
    : "No differences (matches the base branch on these paths).";
  return [
    "## Conflict resolution",
    `Autofix merged \`${pr.baseRef}\` (\`${conflict.base}\`) into the pull request's pre-merge head \`${conflict.from}\` to resolve merge conflicts in:`,
    paths,
    `Inspect the resolution against both parents (\`git diff ${conflict.from}..HEAD\` and \`git diff ${conflict.base}..HEAD\` on those paths) so neither the pull request's intended changes nor the base branch's changes were dropped or broken.`,
    `### Against pre-merge head (\`${conflict.from}..HEAD\`)`,
    againstHead,
    `### Against base (\`${conflict.base}..HEAD\`)`,
    againstBase,
    "",
  ].join("\n\n");
}

/** One diff string paired with the git range that produced it. */
export interface DiffSource {
  diff: string;
  range: string;
}

/**
 * Compute anchorable new-side lines across one or more diffs. For findings whose path had its
 * patch omitted from a bounded diff, stream a targeted local `git diff` for only those paths
 * so line eligibility stays independent of prompt retention.
 */
export async function diffAnchors(
  run: Pick<Run, "checkout" | "log">,
  {
    findings,
    sources,
    context = true,
  }: {
    findings: readonly Finding[];
    sources: readonly DiffSource[];
    context?: boolean;
  },
): Promise<Map<string, Set<number>>> {
  const anchors = new Map<string, Set<number>>();
  for (const source of sources) {
    mergeInto(anchors, diffLines(source.diff, context));
  }
  if (findings.length === 0) {
    return anchors;
  }

  for (const source of sources) {
    const omitted = new Map<string, string | undefined>();
    for (const stat of diffStats(source.diff)) {
      if (stat.omitted) {
        omitted.set(stat.path, stat.previousPath);
      }
    }
    if (omitted.size === 0) {
      continue;
    }

    const wanted = new Map<string, Set<number>>();
    const paths = new Set<string>();
    for (const finding of findings) {
      if (!omitted.has(finding.path) || anchors.get(finding.path)?.has(finding.line)) {
        continue;
      }
      let lines = wanted.get(finding.path);
      if (!lines) {
        lines = new Set();
        wanted.set(finding.path, lines);
      }
      lines.add(finding.line);
      paths.add(finding.path);
      const previousPath = omitted.get(finding.path);
      if (previousPath) {
        paths.add(previousPath);
      }
    }
    if (wanted.size === 0) {
      continue;
    }

    try {
      const resolved = await run.checkout.diffLines(source.range, {
        paths: [...paths],
        context,
        wanted,
      });
      mergeInto(anchors, resolved);
    } catch (error) {
      run.log(
        `couldn't verify anchors for omitted files in ${source.range}: ${(error as Error).message}`,
      );
    }
  }
  return anchors;
}

/** Merge line-number anchor sets from `source` into `target`. */
function mergeInto(target: Map<string, Set<number>>, source: Map<string, Set<number>>): void {
  for (const [path, lines] of source) {
    let set = target.get(path);
    if (!set) {
      set = new Set();
      target.set(path, set);
    }
    for (const line of lines) {
      set.add(line);
    }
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
