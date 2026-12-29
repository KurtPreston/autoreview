# Agent notes

Read [README.md](README.md) first, especially How it works and Development. Follow these
design rules when changing the code.

## Design

- **Autoreview runs the process. Instructions and settings come from somewhere else.** This
  repository owns the deliberation: when to review, how threads move, what gets pushed and posted.
  Personal or team preferences, such as standing instructions, commit conventions and attribution
  settings, belong to whoever runs it. A workflow installs them in its own step before the
  deliberation, for example with `KurtPreston/dotagents`' action, which exports `COPILOT_HOME`.
  Don't hard-code a preferences source in `action.yml` or the loop. `add.sh --setup-action`
  writes those steps into a workflow.
- **Projects own their toolchains; operators choose where to run them.** Keep language-specific
  setup in the project's workflow or dev container, not the loop. A repository file alone must
  not opt a runner into executing container setup, which can run commands on the host.
- **The loop doesn't know which forge it's on.** Talk to the host only through the `Forge`
  interface (`src/forge.ts`). Host specifics stay in `src/github.ts`, `src/gitea.ts`,
  `src/forges.ts` (which picks one), `src/add/` and the templates.
- **Agents answer, the loop acts.** An agent returns a JSON verdict checked against
  `src/schemas.ts`. Only the loop posts, pushes or resolves. Ask fixers for targeted tests;
  the loop runs the full applicable checks so each fix needn't run them twice. Show the fixer
  all eligible threads together so it can fix a shared cause once. Publish one
  coherent change at a time so a timeout can't erase earlier progress. Apply the
  [round thresholds](README.md#how-it-works) only to new findings so low-impact observations
  don't prolong review or silently close existing discussions. Keep the [review prompt](prompts/review.md)
  focused on the goal as well as the diff so reviewers can challenge the approach. Look for
  existing helpers, simpler rules and alternative designs. Put trade-offs that don't warrant
  a fix in the summary, not a thread the fixer will act on.
- **The pull request holds all state.** Markers in comments let a crashed or
  [paused run](README.md#resuming-a-paused-review) resume. A checkpoint isn't a summary:
  running out of time doesn't settle a thread or hand it to the author. Don't add state
  stored anywhere else.
- **The author settles intent.** Respect [human decisions](README.md#author-decisions)
  across review, fixes and later rechecks. Don't make the author defend a rejected
  proposal again, or treat automated replies from a shared login as human approval.

## Validation

```sh
npm ci
npm run typecheck && npm run lint && npm run format:check && npm test
```

For changes to the execution environment, also run `npm run test:devcontainer` with local Docker.

## Pull requests

Autoreview reviews its own changes. When opening a pull request here, add the `autoreview` and
`autofix` labels, such as with `gh pr create --label autoreview --label autofix`.
