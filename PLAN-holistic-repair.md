# Plan: holistic-repair

## Goal

Show the fixer all eligible threads so it can solve shared causes together,
publishing one independently valid change at a time to preserve progress.

## Scope

Change thread repair only. Keep individual replies, human decisions, verification,
CI and conflict repair, forge support and consumer configuration unchanged.
No review profiles, separate planning call or external state.

## Execution rules

- All work happens on `holistic-repair`. One plan, one branch, one commit per phase.
- Prefix every commit with `holistic-repair: `. Reread this plan, implement only
  the current phase, validate, fix failures and commit.
- Log obstacles and workarounds. Stop for a wrong assumption or material scope change.
- Log existing bugs. Fold in related fixes, save small unrelated fixes for separate
  branches from main and leave nuanced ones for discussion.
- Update docs and commit, then remove this plan in its own commit. Obtain approval
  for the public push and PR. Handle separate fixes independently and report
  results, obstacles, bugs and how to try the change.

## Validation

Run `npm ci` for setup, then `npm run typecheck && npm run lint && npm run format:check && npm test`
per phase. Use scripted agents and disposable Git repositories, not live reviews.

## User steps

Before publication, approve the exact push and PR text, including the reviewer
and labels. No consumer setup changes.

## Phases

### Phase 1: Recover multiple replies from one commit

Extend Git comment trailers and recovery in `src/git.ts` and `src/fix.ts`.
Test existing single replies, interrupted posting, already answered threads
and edited comments. Recover each matching reply once before more work.

### Phase 2: Let the fixer choose the next coherent change

Update thread prompts, schema, agent adapter and fix loop. Supply all remaining
eligible threads, accept a nonempty subset of distinct known answers, and
publish at most one checked commit per turn. Reconcile against current threads
and head before publishing. Post individual answers and refresh remaining work.
Test grouped and separate fixes, mixed answers, invalid responses, retries,
concurrent edits and per-thread verification.

### Phase 3: Bound timeout recovery

After a multi-thread call times out, discard unfinished edits and retry with one
designated thread and full context. Respect the run budget. On single-thread
timeout defer just that thread. Test earlier pushes survive and work continues.

## Obstacles

The CLI fixtures for multiple open threads returned unkeyed answers. Updated them
to identify their intended threads rather than allowing ambiguous replies.
The host isolation fixture missed a delayed write in the concurrent suite;
it passed in isolation. The Docker deadline fixture also needed a keyed first fix.

## Found bugs

Needs discussion: on this host the Docker deadline test permits deleting the
probe. Reproduced on unmodified main; left its Linux permission assertion intact.
