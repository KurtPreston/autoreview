# autoreview

Two agents deliberate a pull request on a GitHub or Gitea runner. A **reviewer** (by default `gpt-6.3-astra`) comments on the change. A **fixer** (by default `gemini-4-neon`) answers each comment, the reviewer's or anyone else's: it pushes a fix, replies, or defers. They go back and forth until every thread is either:

- **resolved**: the reviewer accepts the fix or the answer. When settling it took a judgement call, such as a trade-off or a design choice, the thread is resolved but flagged as a **decision** for you to look over, and the pull request gets the `author-review` label, or
- **deferred** to the author: the agents truly can't settle it, for example because it turns on intent nothing in the repository reveals. The pull request gets the `needs-author` label.

By default (`"defer": "best-effort"`) the agents decide what they can and flag it, so a pull request isn't left waiting on you midway. `"defer": "blocking"` defers every judgement call instead. See [Deferral modes](#deferral-modes).

Both agents run through the Copilot CLI. Each has its own label, and a run starts when a pull request carries either, and again on each push or review while it stays:

- **`autoreview`** runs the reviewer. Alone, it posts findings, rechecks them against later commits, and resolves those the author's commits settle. Every open finding waits on the author. If someone else resolves a finding before the reviewer agrees, as another fixing agent might, the reviewer rechecks it and reopens it with a reason if it isn't settled.
- **`autofix`** runs the fixer. Alone, it answers every open thread, including those other bots and people open, leaves its answers open for whoever opened the thread, and notices and fixes failing CI checks on the pull request.
- **Both** run the full deliberation: the fixer answers, and the reviewer verifies every answer, including those in threads it didn't open.

Agents and checks run on the host by default. If your project needs its own toolchain, you can [run them in a dev container](#optional-dev-containers).

## How it works

A deterministic loop (`src/loop.ts`) does all the git and forge work, through a `Forge` interface (`src/forge.ts`) with GitHub and Gitea implementations. Each agent call is one `copilot -p` run that answers with a JSON verdict, which is checked against a schema (`src/schemas.ts`) and retried once if invalid. Within a run, each role reuses its CLI session across turns and retries unless a call times out. Agents never post, push or resolve anything themselves.

The [reviewer](prompts/review.md) looks beyond the diff for existing helpers, simpler rules and alternative designs. A [finding](prompts/common.md) needs a realistic failure, an unmet requirement or a concrete maintenance cost, such as having to update the same rule in two places. A design alternative worth discussing but not clearly better belongs in the review summary, where it won't trigger a fix.

The [fixer](prompts/fix.md) looks for the simplest design that addresses the cause, not necessarily the smallest diff. That can mean removing redundant state or replacing several checks with one shared rule. It can also explain why a minor issue isn't worth the added complexity. The [reviewer](prompts/verify.md) weighs that explanation against the remaining impact and checks whether the fixes together introduced avoidable complexity.

Each step runs only when its role's label is on.

1. **Merge conflicts.** When `autofix` and `fixConflicts` are on, the pull request doesn't already carry `deferLabel` (`needs-author`), and merging the base branch into the pull request's head would conflict, the fixer resolves the conflicts in a merge commit, runs the configured checks, pushes the merge, and posts a top-level comment. The same run then reviews the resolution. After two consecutive autofix merge attempts that still conflict, or if the base and pull request contradict each other, it defers to the author with `needs-author`.

   The workflow templates also include a `push` trigger on `main`/`master` that runs a lightweight `wake` job (`autoreview wake`): it checks open `autofix` pull requests targeting the pushed branch with `git merge-tree` and dispatches `autoreview.yml` (`reason: conflict`) for each one that now conflicts. Because `add.sh` preserves existing workflow files, enabling automatic wake-ups in an existing workflow requires updating it from the matching template:

   - **GitHub** ([`templates/github.yml`](templates/github.yml)): add the `push` trigger, the `wake` job, and `workflow_dispatch` inputs (`pr` and `reason`), and update `autoreview`'s `if:` condition (`github.event_name != 'push'` and the `workflow_dispatch` branch) and `concurrency.group` (`inputs.pr`).
   - **Gitea** ([`templates/gitea.yml`](templates/gitea.yml)): add the `push` trigger, the `wake` job, and `workflow_dispatch` with `pr` and `reason` inputs, and update `autoreview`'s `if:` condition (`github.event_name != 'push'` and `workflow_dispatch`), `concurrency.group`, and `with.pr` input to read `github.event.inputs.pr`.

2. **Recheck.** On a later run with new commits, the reviewer first checks each thread deferred to the author against them. Threads the commits settle are resolved. The rest stay deferred, and nothing is posted in them.
3. **Review.** The reviewer reads the diff (on later runs, only the commits since the last one) and reports up to 10 findings. Findings on lines the diff shows become inline threads. The rest go in the review summary, for the author. In blocking mode, the reviewer can also mark a finding `forAuthor`, which defers it from the start; in best-effort mode every inline finding goes to the fixer.
4. **Fix.** The fixer sees all threads awaiting an answer and chooses which to address together. It can fix a shared cause in one commit or split unrelated work across turns. Each turn answers at least one thread, with a separate `fix`, `reply` or `defer` for each thread it addresses.

   When the fixer agrees with another bot or person but the fix would materially change the pull request's structure or behaviour, it defers, and mentions the person who commented (never a bot). A fix or reply that rests on a judgement call carries a `decision`: what was chosen, and the main alternative.

   For thread, conflict and CI fixes, the fixer is asked to run only the smallest relevant test or reproduction. The loop runs the root config's `checks` and those of the [folder configs](#folder-configs) over the files the fix changes. The fixer gets one retry with the failure in hand. If the checks still fail, autoreview drops the fix and defers the issue with the output.

   Before the next turn, autoreview commits the checked change with the branch name as a prefix, pushes it without force, moves the pending status to it, then posts each answer. Threads fixed together cite the same commit. If posting stops midway, the next run can recover missing fix replies from the head commit. Replies and deferrals need no commit.

   Each call, including a retry, gets its own timer. A timeout discards only unfinished edits. After a multi-thread timeout, the next turn in a fresh session is limited to one thread, with the others still visible for context. A single-thread timeout defers just that thread to you. Reply there to ask the fixer to try again on the next run.

   On the host, autoreview contains commands in a Linux user `systemd` scope when available; where that isn't available, it moves the rest of the run to a fresh standalone checkout (rebasing `GITHUB_WORKSPACE` when it named the replaced checkout) so surviving processes can't pollute later commits, and tells subsequent fixers that gitignored workflow setup (such as installed dependencies) was reset so they can restore prerequisites before running checks.

5. **Verify.** Once the fixer finishes the round, the reviewer sees all its changes together and gives every answered thread a verdict: `resolved` (the thread is resolved, unless a person opened it, who resolves it themselves), `follow-up` (back to the fixer) or `defer`. It may raise new findings, but only on lines that round changed.

   Round 1 accepts all severities. For round 2, only new findings of `minor` or higher open threads. From round 3 on, only `major` and `blocker` do. Lesser findings appear as nonblocking notes in the summary or checkpoint. Existing threads, follow-ups and comments from others aren't filtered.

6. Rounds repeat up to `maxRounds`. A thread whose agents still disagree after `maxExchanges` answers is deferred in blocking mode. In best-effort mode the reviewer decides it instead: it accepts the fixer's answer as a decision, or rules its own way, and the fixer carries out the ruling. A ruling that is still disputed is deferred, and so is anything open at the round cap, in either mode.
7. **Failing CI checks.** When `autofix` and `fixChecks` are on, the fixer inspects any failed CI checks on the pull request's head (with Actions job logs where available), fixes the failure, checks and pushes the commit, and posts a top-level comment. After two consecutive autofix attempts that still fail CI, it defers to the author until a new commit lands.
8. **Summary.** A comment lists what is left for you to decide, what was decided for you to review, what was answered and left open for the commenter, the commits, and the agent calls by model. The [review verdict and handoff](#knowing-when-a-run-is-done) reflect the same work as `needs-author`. The separate `author-review` label marks unreviewed decisions.

Rules that keep a deliberation from running away:

- Only the reviewer resolves threads.
- An outside reply in a deferred thread hands it back to the fixer. A push alone lets the reviewer recheck the deferral, but doesn't send it back to the fixer.
- A ruling at the exchange cap gets one more answer; if the reviewer still isn't satisfied, the thread is deferred.
- Unless an [author decision](#author-decisions) settles it, a person's reply in a thread goes to the fixer when `autofix` is on. With `autoreview` alone, it leaves the thread to the author, and threads others opened are left alone.
- A run with nothing new to review, answer or verify posts no new summary unless the handoff or an author decision needs updating.
- A run started by a push of autoreview's own commit does nothing. Fix commits carry an
  `Autoreview: fixer` trailer, so this works even when one identity does everything.
- If the server rejects a fix and the branch hasn't moved, autoreview discards that fix, defers it to the author and continues. Check repository rules and push permissions, especially for workflow files.
- If someone else advances the branch, the next conflicting push stops the run without posting a reply for that fix. Earlier pushes and replies stand. The run exits unsuccessfully and marks the last head it worked on as an error.

All state lives in the pull request. Each comment ends with a hidden marker (`<!-- autoreview {…} -->`), so a later run can verify posted answers without asking the fixer to repeat them.

A push and its reply are separate operations. If a run stops between them, the fix commit's `Autoreview-Comment` trailer identifies the comment it answered and its content fingerprint. On the same head, if that comment is still last and unchanged in the thread, the next deliberation posts a short reply citing the commit instead of fixing it again. It can't reconstruct the original explanation or decision text. A new head, a new comment or an edit to that comment sends the unanswered thread back to the fixer.

## Author decisions

On the next run, both roles read the PR author's human comments on the PR, in submitted reviews and in review threads. Explicit decisions about intended behavior take precedence over the agents' preferences. They don't waive CI or automatically revert a pushed commit.

To reject an Autoreview finding without another debate, reply **Works as intended** in that thread. With the reviewer enabled, that exact reply (optionally ending in `.` or `!`) settles the finding without a model call for it. You can also explain the decision in your own words and resolve the thread yourself. The reviewer won't reopen it on a later push while your reply is last. Comments alone don't schedule runs.

For PRs published by another account, set the action's `decision-makers` input (CLI: `AUTOREVIEW_DECISION_MAKERS`) to a comma-separated list of additional logins without `@`. Matching is case-insensitive. Forge-identified bots, Autoreview markers and comments starting with 🤖 (including in a Markdown heading) aren't human decisions. Mark automated posts from a shared account: unmarked posts from the same login can't be distinguished from a person's.

## Stacked pull requests

By default, both roles wait if the pull request targets the branch of another open pull request in the same repository, even if that parent is unlabelled or a draft. The run logs the parent's number and skips agent calls, container startup, comments and statuses. Labels stay in place. Set `"waitForStack": false` to work on every layer independently.

After merging a parent, restack and retarget the child. Autoreview checks again on a push or base edit; it doesn't merge or rebase branches itself. A parent merge alone doesn't start a child run. If your forge sends neither event, reapply a role label. Existing workflows should add `edited` to `pull_request.types` to pick up retargets.

Changing the target branch or rewriting the reviewed history triggers a full review of the current diff. Reviews from before Autoreview recorded the target branch also get one full review on the next run.

## Deferral modes

`defer` in the config sets how readily a thread goes to the author.

**`best-effort`** (the default) defers only what the agents truly can't settle:

- intent or outside constraints that neither the pull request's description, a plan it links to, nor the repository's documents reveal;
- anything destructive or irreversible: deleting data, dropping a feature, or rewriting history;
- visual judgement, while `visual` is false;
- a fix that times out or still fails the checks after its retry.

For everything else, such as trade-offs, design choices within the pull request's scope, or interface and format changes a fix needs, the fixer picks the most conservative reasonable fix, commits it, and flags it as a decision. The summary lists decisions under "Decided for you, to review", with the file and line, what was chosen, and the alternative. The `author-review` label (`decisionLabel`) means "look at these when you review", not "blocked". A decision stays listed until a person replies in its thread.

**`blocking`** defers any judgement call: an unclear resolution, or one that would change the pull request's design, scope, a public interface, a format or visible behaviour.

## Resuming a paused review

If you see **Autoreview · paused**, rerun the workflow that posted the checkpoint or wait for the next eligible event, such as a new push or reapplying a role label. Autoreview doesn't schedule another job. The workflow can finish successfully while `autoreview/deliberation` stays **pending**. The checkpoint isn't a final summary and doesn't hand unfinished threads to you.

The action uses two limits, measured from the start of the action, including tool installation:

- `fix-minutes` (default `100`): stop starting new thread and CI fixes. Finish the current fix and verify answers while time remains.
- `work-minutes` (default `110`): stop agent calls and checks. Discard unfinished edits, keep published fixes, and leave time for the checkpoint, cleanup and configured workflow dispatch.

Set both to positive whole minutes, with `fix-minutes` smaller than `work-minutes`. Leave room in the job timeout (120 minutes in the templates) for steps before the action and for cleanup afterwards. For a 60-minute job, for example, set `fix-minutes: 40` and `work-minutes: 50` under `with:`. Local runs have no overall budget unless you pass both `--fix-minutes` and `--work-minutes`. The [per-call timeout](#configuration) still applies.

On the same head and target branch, a new run resumes the round from the pull request, not the old CLI session. It verifies outstanding answers without repeating completed fixes. New author commits still get reviewed.

## Knowing when a run is done

Check `autoreview/deliberation` on the pull request's **current head** for review readiness. A successful workflow means the job ran successfully, not that the review passed.

| Review state                                           | `autoreview/deliberation` | Workflow              |
| ------------------------------------------------------ | ------------------------- | --------------------- |
| Running                                                | `pending`                 | Running               |
| [Paused at the time budget](#resuming-a-paused-review) | `pending`                 | Succeeds              |
| Complete, work left for the author                     | `failure`                 | Succeeds              |
| Complete, no author work                               | `success`                 | Succeeds              |
| Operational failure, cancellation or runner timeout    | `error`                   | Fails or is cancelled |

The same work sets the configured `deferLabel` (default `needs-author`) and turns the verdict red: deferred threads, open findings from our reviewer when `autofix` is off, and CI deferred on this head. That includes outstanding major and blocker findings, without a separate severity cutoff. Resolved decisions (`author-review`), answers left for the original commenter and advisory notes don't block. Autoreview ignores its own status when looking for failing CI.

While a run works, the `autoreview/deliberation` status follows each push. The status and log show steps such as `Round 1: fixing thread 3 of 10`, `Round 1: pushed fix for thread 3 of 10` and `Round 1: verifying answers`. The numbers count threads that need answers, not commits. The log also notes when each agent call starts and ends, and every 30 seconds while one is still working.

After each successful push, autoreview marks the previous head (including the original pull request head) as successful with `Superseded by abc1234`, naming the next commit. This means the run moved on, not that the review passed.

On GitHub the status links to the run. Setting it needs the workflow's `statuses: write` permission; without that, the run logs a note and carries on. A branch rule can require the status, but only labelled pull requests get one. If a superseded commit becomes a branch head again, its success can satisfy that rule until a new run updates it.

Autoreview starts the workflows in `dispatch` once at the end of a run that pushed fixes, not after each thread. A run interrupted before dispatch may leave its pushes without those checks. Workflows the host triggers directly on push follow the repository's own rules.

### Reading the author handoff

Wait until no autoreview workflow is queued or running. Read the latest summary from Autoreview and check that its PR number, head SHA and target branch still match and no checkpoint follows it. With only `autofix` on, the role is `fixer` instead of `reviewer`. The hidden marker for a red review might look like this:

```html
<!-- autoreview {"role":"reviewer","kind":"summary","head":"<sha>","baseRef":"main","handoff":{"version":1,"pr":42,"items":[{"kind":"thread","commentId":91},{"kind":"ci","commentId":105}]}} -->
```

`items` replaces the entire previous list. Each `commentId` is a positive number: the **first review comment** in a `thread`, or the **top-level `ci-fix` deferral comment** for `ci`. Use those IDs, not file positions or prose. A green summary explicitly clears the list:

```html
<!-- autoreview {"role":"reviewer","kind":"summary","head":"<sha>","baseRef":"main","handoff":{"version":1,"pr":42,"items":[]}} -->
```

An idle rerun leaves unresolved work red without posting another summary. Older summaries without `handoff` still mark review history, but aren't repair requests. Neither are checkpoints. Only act on a completed `failure` with a matching version 1 handoff.

### Requesting another review

1. Keep both `autoreview` and `autofix` enabled. A person or outside repairer should reply in **each deferred thread** with the fix or explanation, without resolving it. A top-level comment doesn't count. A CI deferral instead lasts until a new commit lands.
2. After the replies, **start an eligible run**, even if nothing was pushed. For example, reapply a role label or rerun a workflow that previously deliberated. An inline reply alone isn't a reliable trigger: the GitHub template listens for submitted reviews, not individual replies, and the Gitea template doesn't listen for reviews. On GitHub, events created with the workflow's own token generally don't start another workflow. A run triggered by autoreview's own push is skipped.
3. Look for a **new summary comment**, not a new SHA. On the same commit the fixer can answer and the reviewer can verify without reviewing the diff again. The new handoff lists everything still outstanding, even if the same item needs another answer.

An external consumer can coordinate one repair job for the whole list per summary. Use the summary comment ID to avoid repeating a job on an idle rerun. The consumer decides when to retry or escalate; autoreview doesn't schedule external repairs.

## Setup on GitHub

Nothing to create: both roles post and push as `github-actions[bot]` with the workflow's own token, and each comment names its role. For each repository:

```sh
git clone https://github.com/KurtPreston/autoreview.git ~/Code/autoreview
~/Code/autoreview/add.sh path/to/repo
```

This writes `.github/workflows/autoreview.yml` and creates the `autoreview`, `autofix`, `needs-author` and `author-review` labels, using your `gh` login or `GITHUB_TOKEN`. When it finds checks in the project's npm scripts or workflows to start after a fix, it also writes [`.autoreview.json`](#configuration) with them; otherwise the defaults apply and there's no config to write. Existing files are kept. Review the generated config's `checks`, if any, then commit the new files.

- **Copilot.** The workflow grants `copilot-requests: write`, so the Copilot CLI runs on the workflow's token. In an organization's repository, usage is billed to the organization, which needs the Copilot policy "Allow use of Copilot CLI billed to the organization" and the configured models allowed. In a personal repository it bills the owner's seat. If that account has no Copilot, store a fine-grained token from an account that does, with the **Copilot Requests** permission, as the repository secret `COPILOT_GITHUB_TOKEN`, and the workflow uses it instead.
- **Checks on fixes.** Pushes made with the workflow's token start no workflows, so the other checks wouldn't see autoreview's fixes. By default, `add.sh` lists the project's pull request workflows that have a `workflow_dispatch` trigger in the config's `dispatch`, and autoreview starts them after pushing (those pushes still create `pull_request` runs awaiting approval; leave them). To trigger native `pull_request` checks directly so failures appear in the pull request's Checks tab and fire `workflow_run`, install a GitHub App with only **Contents: Read and write** and pass `push-app-id` and `push-app-private-key` to the action. Autoreview then mints a short-lived `contents: write` token per push, keeps all comments and statuses on `GITHUB_TOKEN` (`github-actions[bot]`), and skips `dispatch`.
- **Restricted actions.** If the organization only allows its own actions, either ask an admin to allow `KurtPreston/autoreview` pinned to a commit, or run `add.sh --vendor`, which copies the action into `.github/actions/autoreview/` and uses that. Rerun it to update the copy.
- **Other reviewers and CI failures.** The workflow also starts when someone submits a review or when a CI check suite fails (`check_suite`), so the fixer answers other bots and people and repairs failing CI checks promptly. Reviews autoreview posts with the workflow's token start no runs.
- Pull requests from forks are skipped. Labelled drafts are deliberated, so a pull request can be hardened before people review it.

## Setup on Gitea

Do this once for your account:

1. Create two Gitea users, `autoreview-reviewer` and `autoreview-fixer`: Site Administration → User Accounts → Create User Account, or `gitea admin user create --username autoreview-reviewer --email … --random-password` on the server.
2. Signed in as each bot, create an access token with read and write access to repositories and issues (Settings → Applications).
3. Create a fine-grained GitHub token with the **Copilot Requests** permission, for the Copilot CLI.
4. Store the three as Actions secrets on your own account, so every repository you own can read them: `COPILOT_GITHUB_TOKEN`, `AUTOREVIEW_REVIEWER_TOKEN` and `AUTOREVIEW_FIXER_TOKEN`. Use Settings → Actions → Secrets, or run `add.sh <repo> --secrets`, which takes each from the environment or asks for it.

Then, for each repository:

```sh
git clone https://github.com/KurtPreston/autoreview.git ~/Code/autoreview
~/Code/autoreview/add.sh path/to/repo --setup-action https://github.com/KurtPreston/dotagents@main
```

This writes `.gitea/workflows/autoreview.yml`, creates the labels, including `autofix`, and gives both bots write access. Gitea adds collaborators without an invitation. It uses your `tea` login, or `GITEA_TOKEN`. When it finds checks in the project's npm scripts, it also writes [`.autoreview.json`](#configuration) with them; otherwise there's no config to write. Existing files are kept. Review the generated config's `checks`, if any, then commit the new files.

Without the bot secrets, both roles post with the workflow's built-in token, as one identity. Pushes made with that token don't start workflows; list checks in `dispatch` to start them after a fix (Gitea 1.23 or later).

On Gitea, runs start on pull request events and on failed CI workflows (`workflow_run`, Gitea 1.25+), not reviews, so the fixer answers others' comments on the next push or label change. A failed workflow's run first finds the pull request it tested, in a small job, so its deliberation waits for that pull request's other runs where Gitea honours job `concurrency`.

### `add.sh` options

`--ref` (the autoreview ref the workflow uses, default `main`), `--vendor` (copy the action into the repository), [`--devcontainer`](#optional-dev-containers), `--setup-action` (a step to run before deliberating, repeatable; see [Standing instructions](#standing-instructions)), `--runs-on` (the runner label), and on Gitea `--secrets` and `--reviewer`/`--fixer` (bot names). The forge is chosen from the repository's origin.

## Optional dev containers

Use a dev container when the agents and checks need the same tools developers use. The project defines the environment; the person running autoreview chooses whether to use it.

Autoreview starts the container just before the first agent call. A repeat run on an already reviewed commit with an unchanged target branch skips startup unless a thread or failing CI check still needs an agent.

| How you run it                               | What happens                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------- |
| Default                                      | Run on the host, even if the project has a dev container. No Docker required. |
| `devcontainer: true` or `run --devcontainer` | Start one container at the pull request head for all agent calls and checks.  |
| Opted in but setup fails                     | Stop before the first agent call. Never fall back to the host.                |

**Only opt in for trusted pull requests.** A [dev container definition](https://containers.dev/implementors/json_reference/) can run commands on the host and request mounts. This is not a sandbox, even with `--dry-run`. Container runs skip pull requests whose head isn't a branch of the repository, such as forks, whichever role is enabled. Don't combine it with `--trusted-config`: trusting only the base isn't enough to run setup from the head.

1. Commit either `.devcontainer/devcontainer.json` or `.devcontainer.json`. Use a single Linux image or Dockerfile with Git, `sh` and a user who can write to the mounted checkout. Docker Compose isn't supported. Install project dependencies in lifecycle commands such as `postCreateCommand`. Keep generated files ignored and the checkout clean. Leave the checks themselves in [`.autoreview.json`](#configuration).
2. Use a runner with a local Docker engine that can bind-mount the workspace. Store a **separate** [fine-grained token](https://github.com/settings/personal-access-tokens/new) with **Copilot Requests** and no repository write access as `COPILOT_GITHUB_TOKEN`. On GitHub use `gh secret set COPILOT_GITHUB_TOKEN --repo OWNER/REPO`; on Gitea use Actions secrets. Autoreview rejects missing or reused forge tokens, but can't verify the permissions you granted.
3. For a new workflow, run `./add.sh path/to/repo --devcontainer`. For an existing one, remove host project installs such as `npm ci` once the container handles them. Keep checkout and any standing-instruction steps. Add these inputs to the deliberation step, replacing any `github.token` fallback:

   ```yaml
   with:
     devcontainer: true
     copilot-token: ${{ secrets.COPILOT_GITHUB_TOKEN }}
   ```

To try it locally, set `COPILOT_GITHUB_TOKEN` separately from your forge login and run the following from the autoreview clone. `npm ci` installs the pinned [Dev Container CLI](https://github.com/devcontainers/cli); the action installs it for you.

```sh
npm ci
PATH="$PWD/node_modules/.bin:$PATH" ./src/autoreview.ts run --repo path/to/repo --pr 42 --devcontainer --dry-run
```

Look for `dev container ready` before the first agent call. If startup fails, check `docker info`, the setup command in the log, and whether setup changed tracked files or created unignored files. Setup has 15 minutes. The host stages the Linux Copilot executable with `npm` and `tar`; the image doesn't need Node for autoreview.

The container sees a disposable checkout with Git history but no authenticated remote. The host commits, pushes and posts. Only agent calls receive the Copilot token, not setup or the checks run by the loop. If a fixer turn times out, autoreview restarts the container to stop leftover processes before discarding edits. This also stops background services started by lifecycle commands, which aren't rerun. The container and scratch checkout are removed after the run.

## Configuration

`.autoreview.json` at the repository root. The file is optional, and so is every field in it; without it, the defaults apply:

| Field                     | Default                                                 | Meaning                                                                                                                                                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reviewer`, `fixer`       | `gpt-6.3-astra`, `gemini-4-neon`, both at `high` effort | `{ "model": "…", "effort": "…" }` for each role: any model the Copilot CLI accepts                                                                                                                                                                                                            |
| `checks`                  | `[]`                                                    | Commands a fix must pass before it is pushed                                                                                                                                                                                                                                                  |
| `heavyChecks`             | `[]`                                                    | Slower checks (tests, renders), run only with `heavy: true` on the action. Until then the fixer may not run them                                                                                                                                                                              |
| `visual`                  | `false`                                                 | Whether visual results can be checked. While it's false, findings that can only be judged by eye are deferred                                                                                                                                                                                 |
| `fixChecks`               | `true`                                                  | When `autofix` is on, notice failing CI checks on the pull request and fix them (up to two consecutive attempts before deferring to the author)                                                                                                                                               |
| `fixConflicts`            | `true`                                                  | When `autofix` is on, resolve merge conflicts against the base branch in a merge commit before reviewing (up to two consecutive attempts before deferring to the author)                                                                                                                      |
| `waitForStack`            | `true`                                                  | [Wait for an open pull request on the base branch](#stacked-pull-requests) before reviewing or fixing                                                                                                                                                                                         |
| `defer`                   | `best-effort`                                           | `best-effort`: the agents decide judgement calls themselves and flag them; only what they truly can't settle is deferred. `blocking`: any judgement call is deferred. See [Deferral modes](#deferral-modes)                                                                                   |
| `maxRounds`               | `3`                                                     | Fix-and-verify rounds per run                                                                                                                                                                                                                                                                 |
| `maxExchanges`            | `2`                                                     | Answers a thread may get before it is deferred as a disagreement                                                                                                                                                                                                                              |
| `context`                 | `["AGENTS.md"]`                                         | Files the agents read first for the project's conventions. A bare filename, such as `AGENTS.md`, is also picked up from every folder the pull request changes and the folders above it, so a monorepo's per-folder conventions apply where they belong. Use `./AGENTS.md` for the root's only |
| `reviewLabel`, `fixLabel` | `autoreview`, `autofix`                                 | The labels that run the reviewer and the fixer                                                                                                                                                                                                                                                |
| `deferLabel`              | `needs-author`                                          | The label marking threads left to you                                                                                                                                                                                                                                                         |
| `decisionLabel`           | `author-review`                                         | The label marking decisions the agents made for you to look over. It doesn't block anything                                                                                                                                                                                                   |
| `agentTimeoutMinutes`     | `30`                                                    | Minutes per agent call, separate from the workflow's overall job limit (120 minutes in the templates)                                                                                                                                                                                         |
| `dispatch`                | `[]`                                                    | Workflow files, such as `["checks.yml"]`, to start on the branch after a run pushes fixes. Pushes made with a workflow's own token start no workflows, so list the checks that should see the fixes. Each needs a `workflow_dispatch` trigger                                                 |

The config is read from the pull request's head, so a pull request can change its own checks.

### Folder configs

In a monorepo, each folder can have its own `.autoreview.json` for the code under it. A folder's file may set only `checks`, `heavyChecks` and `context`. Settings for the whole run, such as the models, labels and `defer`, belong in the root file, and a folder file that sets one is an error.

- **Checks add up.** A fix runs the root's checks, then those of each folder file in the folders it changes and the folders above them, shallowest first. Each folder's checks run with that folder as the working directory. A folder the fix doesn't touch isn't checked. The fixer's prompt lists the checks for the folders of the thread's file, each with its folder. Without `heavy: true`, the fixer may not run any folder's heavy checks, since a fix can reach any package.
- **Context is relative to the folder.** Both agents read a folder file's `context` when the pull request changes files in that folder or below it, on top of the root's, and apply it to all the code under that folder, wherever the file itself sits.
- **Read once, from the head.** Folder files are read from the pull request's head when a run starts, so a pull request can change them, but a fix can't loosen the checks it's held to.

```text
.autoreview.json              {"checks": ["npm run lint"]}
packages/AGENTS.md
packages/api/.autoreview.json {"checks": ["npm ci && npm run typecheck"], "heavyChecks": ["npm test"], "context": ["docs/api.md"]}
packages/web/.autoreview.json {"checks": ["npm ci && npm run build"]}
```

Here, a fix to `packages/api/src/routes.ts` must pass `npm run lint` at the root, then `npm ci && npm run typecheck` in `packages/api`, and `npm test` there too on a heavy runner. `packages/web`'s checks don't run. The agents read `AGENTS.md`, `packages/AGENTS.md` and `packages/api/docs/api.md`.

In host mode the workflow template runs `npm ci` only at the root, so a folder whose checks need its own dependencies installs them itself, as above.

### Instruction files

Path-specific Copilot instructions, the `*.instructions.md` files under `.github/instructions`, are read too, with no configuration. Each one whose `applyTo` globs (comma-separated, relative to the root) match a file the pull request changes is listed for the agents, with its pattern, so they apply it to the files it covers. A file without `applyTo` applies to nothing. `excludeAgent: "code-review"` keeps a file from the reviewer, and `"cloud-agent"` keeps it from the fixer. The files are read from the pull request's head when a run starts.

## Standing instructions

Autoreview runs the deliberation. It doesn't decide what conventions the agents follow. The agents read whatever Copilot CLI instructions and settings `COPILOT_HOME` holds (by default `~/.copilot`). To give them yours, install them in a workflow step before the autoreview step that exports `COPILOT_HOME`. For [dotagents](https://github.com/KurtPreston/dotagents), which also turns off attribution trailers:

```yaml
- uses: https://github.com/KurtPreston/dotagents@main
- uses: https://github.com/KurtPreston/autoreview@main
  with: …
```

On GitHub, name actions as `KurtPreston/dotagents@main` rather than by URL. `add.sh --setup-action <uses>` writes such steps into a new workflow.

In container mode, autoreview copies only `copilot-instructions.md` and `instructions/` from `COPILOT_HOME` into a fresh Copilot home. It doesn't share host settings, logins or previous sessions.

## The action

`action.yml` is a composite action that uses only GitHub-owned actions. It sets up Node and the CLI, points the checkout's `origin` at the pushing token and names commits after its user (`setup-git.sh`), and runs the loop from a copy outside the checkout. Its inputs are `copilot-token` (default on the host: the workflow's token), `reviewer-token`, `fixer-token`, `push-app-id` and `push-app-private-key` (optional GitHub App credentials used only for pushing fixes, skipping `dispatch`), `token` (the fallback, default: the workflow's token), [`decision-makers`](#author-decisions), `pr`, `reason` (defaults to `workflow_dispatch`'s `inputs.reason`, such as `"conflict"`; new GitHub and Gitea workflows generated by `add.sh` declare it under `workflow_dispatch.inputs`, and existing workflows must add it manually because `add.sh` leaves existing workflows intact), `heavy`, `copilot-version`, [`fix-minutes` and `work-minutes`](#resuming-a-paused-review), and [`devcontainer`](#optional-dev-containers) (default: `false`).

Agents run without the forge tokens in their environment, so the Copilot CLI uses `copilot-token` and only the loop can post or push.

In host mode the workflow template installs the project's npm dependencies first when it has a lockfile.

## Running it locally

```sh
./src/autoreview.ts run --pr 42 --repo path/to/repo --dry-run
```

`--dry-run` deliberates against an in-memory copy of the pull request. It prints every comment it would post, makes commits only in a temporary worktree, and pushes nothing. Without `--dry-run`, it posts and pushes for real as one identity: on GitHub `GITHUB_TOKEN`, `GH_TOKEN` or your `gh` login; on Gitea `GITEA_TOKEN` or your `tea` login. With `AUTOREVIEW_REVIEWER_TOKEN` and `AUTOREVIEW_FIXER_TOKEN` set, it posts as the two of them. The forge is chosen from the origin's host (`github.com` and `*.ghe.com` are GitHub); `AUTOREVIEW_FORGE=github` or `gitea` overrides it, such as for GitHub Enterprise Server. `--force` deliberates without either label (playing both roles), or on a closed pull request. `threads --pr 42` lists a pull request's review threads.

Agent calls write their task and answer under `$TMPDIR/autoreview-<role>-*`, and the directory is kept when a call fails. Node runs with `--use-system-ca`, so servers with a private certificate authority work when the system trusts it.

### Running it for someone else's repository

When you run autoreview on pull requests you didn't write, such as from a scheduled job on your own machine, a pull request shouldn't be able to change how it's reviewed:

- `--trusted-config` reads `.autoreview.json` and every folder's file from the pull request's base rather than its head, so a pull request can't add checks to run or loosen the ones its fixes answer to. A folder it moves keeps its checks where it went only when its file moves with it unchanged; otherwise, while the folder is gone, every fix fails the folder's checks, and is deferred.
- `--config <file>` uses your own file as the root config instead of the repository's. Folder files still come from the repository, so pass `--trusted-config` too.
- `--notice <text>` posts your text once on each pull request autoreview acts on, such as who runs autoreview and why. Use it when autoreview posts as you, so readers don't take its comments for your own review. A later run, even with a different notice, doesn't post another.

Agents still run with every tool allowed and read the repository's instructions from the head, so run it only where that's acceptable, such as a sandboxed machine.

## Development

The tool is TypeScript run directly by Node's type stripping (Node 22.20 or later), with no build step and no runtime dependencies. Avoid syntax that stripping rejects: enums, namespaces, and constructor parameter properties.

```sh
npm ci
npm run typecheck && npm run lint && npm run format:check && npm test
```

The tests run whole deliberations against a real git repository with a bare origin, an in-memory forge (`src/memory.ts`), and scripted agents. They also run the agent runner against a fake Copilot CLI (`test/fake-copilot.ts`). `.github/workflows/checks.yml` and `.gitea/workflows/checks.yml` run the same commands on every push and pull request.

With local Docker, run `npm run test:devcontainer` separately. It uses a fake Copilot CLI, a disposable Git origin and no live tokens. Expect both push and dry-run scenarios to retry a failed nested check and finish verification, and the cancellation cases to remove only their own containers. GitHub runs this suite in a separate job.

## Not yet

- Pull requests from forks. The workflow's token can't push to them, so the GitHub workflow skips them.
- Visual verification and heavy checks, which wait for a stronger runner. When they arrive, set the workflow's `runs-on`, pass `heavy: true`, and set `visual` once the fixer can render and attach pictures.
- Review-triggered runs on Gitea. Its workflows start on pull request events only.
