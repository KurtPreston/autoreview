# Plan: review-budget

## Goal

Avoid running a project's full checks twice per fix. Finish long jobs with an
explicit checkpoint instead of losing the last turn to the runner's timeout.

## Scope

Targeted checks for both thread and CI fixes, a configurable action and CLI
budget, resumption from PR state, and progressive severity filters for new
findings. No automatic job chaining, workflow permission changes, model
changes or new round limits.

## Execution rules

- All work happens on the `review-budget` branch. One plan, one branch, one commit per phase.
- Prefix every commit message with `review-budget: `.
- For each phase: implement only its scope, run validation, fix failures, commit.
- Work around small obstacles and log them under Obstacles. Stop only if a
  fundamental assumption is wrong or a finding reshapes the effort.
- Log existing bugs found along the way under Found bugs. Fold in fixes that
  belong to this effort, save small unrelated fixes for their own branches,
  and leave nuanced ones unfixed for discussion.
- After the last phase: update docs and commit, delete this file and commit,
  then ask before pushing or opening a PR in this public repository. Fix
  separate small bugs on independent branches from the base. Report results,
  obstacles, bugs and workarounds, and how to try the changes.

## Validation

Run `npm run typecheck && npm run lint && npm run format:check && npm test`
for each phase. Run `npm run test:devcontainer` with local Docker for execution
changes. Use controlled clocks and scripted agents, not real two-hour jobs.

## Phases

### Phase 1: Target the fixer's checks

Update the thread and CI prompts together. Ask for the smallest useful test
or reproduction, not the full configured suite. Keep the loop's mandatory
root and affected-folder checks, retry, heavy-check restrictions, shared fixer
session and per-fix publication. Cover both prompt paths and validation failures.

### Phase 2: Pause and resume deliberation

Add a distinct checkpoint outcome, PR marker and pending status. Stop taking
new fixes, including CI repair, at the soft cutoff. Verify completed answers
while time remains. Preserve pushes and dispatch; never claim completion,
defer unfinished work or spend the round cap just because time ran out.
Resume on the next eligible run, skipping verified changes but not unverified
work or later author edits. Test interrupted rounds, CI, and normal completion.

### Phase 3: Bound live work and expose the budget

Start the clock at action entry. Default to 100 minutes for starting fixes
and 110 minutes for agent work and checks, leaving headroom in the 120-minute
templates. Validate configurable limits; local CLI runs default to unlimited.
Stop in-flight agents and checks at the work deadline, clean up unpublished
edits and checkpoint. Preserve ordinary call timeouts, cancellation and real
failures. Test deadline handling, retries, input wiring and cleanup.

### Phase 4: Raise the bar for new findings in later rounds

Round 1 accepts all severities. New findings entering round 2 must be at least
minor. From round 3 on, only major and blocker findings open new threads.
Keep lower-severity findings as nonblocking notes, not fixer work or author
deferrals. Apply this when verifying the preceding round, including across a
budget pause. Preserve existing threads, follow-ups and outside comments.
Test the boundaries, the round cap and checkpoint resumption.

## Obstacles

None so far.

## Found bugs

None so far.
