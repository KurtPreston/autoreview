# Plan: review-gate

## Goal

Report whether a completed review needs author work independently of workflow health.
Give consumers the exact outstanding comment IDs without making them parse the summary.

## Scope

Keep the verdict, configured defer label and handoff tied to one set of author work.
Use existing forge operations, review triggers and thread ownership. Do not change
round limits, time budgets or resolution rules. Scheduling, retry limits, escalation,
draft handling and notifications belong to consumers.

## Execution rules

- Work only on `review-gate`, based on `origin/main`. One commit per phase, prefixed
  `review-gate: `. Validate before every commit, including this plan and its removal.
- Log obstacles and workarounds below. Stop if the contract would need to change or
  require another integration. Fold in directly related fixes and flag unrelated bugs
  separately for discussion.
- After implementation, update the README and commit, then remove this plan in its own
  commit. Report the changes, validation, examples, obstacles and remaining live checks.
  Show the exact diff and proposed pull request text before requesting a push. Obtain
  separate approval for opening the ready pull request with `autoreview` and `autofix`.

## Validation

Use Node 22.20 or later. Install with `npm ci` only if dependencies are missing.
Run `npm run typecheck && npm run lint && npm run format:check && npm test` before
each commit. Use scripted agents and offline forges only. No execution environment changes.

## Phases

### Phase 1: Publish the outstanding set

Use the existing thread and CI classifications in the summary to build a version 1
handoff with the PR number and positive numeric comment IDs. Use the first comment of
each outstanding thread and the top-level deferral for active CI on the published head.
Keep old markers readable. Test mixed and empty sets, stale CI, decisions and checkpoints.

### Phase 2: Report readiness and prove re-review

Route completed reviews through the existing ordered status writer: `failure` for
outstanding work, `success` otherwise. Preserve `pending` for pauses, `error` for
operational failures, supersession, permission diagnostics and workflow exit behavior.
On idle reruns evaluate outstanding work without publishing another summary. Exercise
four fixes out of five findings, repeated handoffs and reply-only verification on one
SHA, advisory-only results, cancellation, delayed writes and both forges' own-check filters.

### Phase 3: Document the contract

Document the verdict table, marker examples, how to select a current summary, and how
to trigger a real run after replying in each deferred thread, even without a push.

## Obstacles

The GitHub review comment query used a deprecated 32-bit ID. Read the full database ID
and reject unsafe or missing IDs rather than publishing a wrong comment reference.

The test compiler targets ES2023. Use the existing delayed-write promise pattern instead
of `Promise.withResolvers` so the race test needs no compiler changes.

## Found bugs

In scope: CI repair and summary classification use the starting head even after a
thread fix moves the branch. Align active CI deferrals with the published head in phase 1.
