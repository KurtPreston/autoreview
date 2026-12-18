# Plan: devcontainers

## Goal

**Dev containers are optional.** Autoreview runs on the host unless the operator
sets `devcontainer: true` on the action or passes `--devcontainer` to `run`.
The presence of a container definition alone changes nothing.

When enabled, the reviewer, fixer, verifier and configured checks share one
project environment for the run. If it cannot start, stop before spending an
agent call. Never silently switch to the host.

## Scope

| Operator choice | Project definition                        | Result                                                           |
| --------------- | ----------------------------------------- | ---------------------------------------------------------------- |
| Default         | Absent, present or broken                 | Existing host behavior. No Docker or new credential required.    |
| Opt in          | One supported definition                  | Start it at the PR head, run setup, deliberate, tear it down.    |
| Opt in          | Missing, ambiguous, unsupported or broken | Identify the failed prerequisite or setup step and fail the run. |

- Use the [Dev Container CLI](https://github.com/devcontainers/cli) with local
  Docker and one Linux container defined by an image or Dockerfile. Support
  `.devcontainer/devcontainer.json` and `.devcontainer.json`, including lifecycle
  setup. The project supplies its toolchain and dependencies. `.autoreview.json`
  still defines checks, not where they run.
- Support GitHub, Gitea, local runs and dry runs. Keep Git operations that change
  history, forge access, status updates and verdict validation on the host.
  No changes to review policy, labels or retry limits.
- Trusted projects only. A definition can run host commands and request mounts;
  this is **not** a sandbox. Only enable it where the workflow, PR head and
  definition are trusted. Reject `--trusted-config` with `--devcontainer`:
  reading checks from the base does not make setup from the head trustworthy.
- Defer Compose, choosing among multiple definitions, remote Docker, persistent
  containers and custom cache infrastructure. Reuse normal Docker build caches.
  No changes to consuming repositories or other review tools.

## Execution rules

- All work happens on the `devcontainers` branch. One plan, one branch, one commit per phase.
- Prefix every commit message with `devcontainers: `.
- Reread this plan before each phase. Implement only its scope, run validation,
  fix failures and commit. Do not start implementation before plan approval.
- Work around small obstacles and record them below. Stop if a fundamental
  assumption is wrong or a finding reshapes the effort.
- Log existing bugs under Found bugs. Fold in fixes within scope, save small
  unrelated fixes for separate branches, and leave nuanced ones for discussion.
- After the last phase, update docs and commit, then delete this plan in its
  own commit. Show the exact branch changes, PR title and body for approval
  before pushing or opening the public PR against `main`. Apply `autoreview`
  and `autofix`. Handle each small unrelated bug on its own branch from `main`
  and its own PR. Report commits, validation, how to try it, obstacles, bugs
  and follow-ups.

## Validation

With dependencies from `npm ci`, run this after every phase and the docs update:

```sh
npm run typecheck && npm run lint && npm run format:check && npm test
```

Use the existing fake Copilot CLI and bare Git origin for deterministic tests.
Keep the default suite independent of Docker, external accounts and live models.
From phase 2 on, also exercise the container path on a Docker runner. Phase 5
makes that smoke test repeatable in CI. A skipped Docker test is not a pass.

## User steps

- **Phase 2, if local Docker is unavailable:** start a Docker engine that can
  bind-mount the checkout and verify `docker info`. The implementation should
  pin the CLI used for testing; no global installation is required for host runs.
- **Adoption only, not needed for tests:** create a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new)
  with **Copilot Requests** and no repository write access. For GitHub Actions,
  run `gh secret set COPILOT_GITHUB_TOKEN --repo OWNER/REPO` and enter it at
  the prompt. For Gitea, set the same Actions secret in the repository settings.
  Pass that secret directly to `copilot-token`, not a workflow-token fallback.
  For local use, supply it as `COPILOT_GITHUB_TOKEN` via a secret manager.
- **Publication:** approve the public push and PR after reviewing the exact changes.

## Phases

### Phase 1: Give agents and checks one execution boundary

Trace [agent calls](src/agent.ts), [role sessions](src/agents.ts) and
[check execution](src/git.ts) through the [loop](src/loop.ts). Extract only
what must vary to launch an agent or a check in another environment. Leave
Git commands and forge calls outside that boundary. Keep the host path the
default; do not expose a partially working flag.

Prove host behavior is unchanged: working directories, root and nested checks,
heavy-check restrictions, output tails, role permissions, retry sessions,
timeouts and cancellation. Cover the CI fixer as well as thread fixes.

### Phase 2: Provision one clean workspace and container per run

Use the [checkout preparation](src/autoreview.ts) to identify the exact head.
For container runs, prepare a disposable, self-contained checkout with the
history agents need. Do not mount the caller's Git worktree, its parent Git
directory or the authenticated origin written by [setup-git.sh](setup-git.sh).
Use the disposable checkout for host-side diff, discard and commit operations;
push its commits via host-only authentication, preserving non-force rejection.

Use the official CLI to read the definition, bring it up and wait for lifecycle
setup to finish. Use the reported workspace path and remote user. Keep generated
lockfiles and runtime files out of fixes. Refuse a dirty tracked or untracked
checkout after setup; ignored dependencies may remain. Identify resources with
a unique run label, not a shared path. Bound setup time and report progress.

Test an image and a Dockerfile, missing or conflicting definitions, Compose,
missing Docker, failed setup and cancellation during startup. Verify Git history,
clean status, no token-bearing remote, writable files, no accidental changes to
the caller's checkout, and cleanup of only this run's resources even when startup
fails before returning a container ID.

### Phase 3: Run every agent and check in the same environment

Connect `run --devcontainer` to the execution boundary after the existing skip
and eligibility checks, inside the run's status and cancellation handling.
Start once, before the first agent. Skip setup for `threads`, ineligible PRs
and the loop's own pushes. Dry runs use the same environment without posting
or pushing. Report environment failures distinctly from a failing project check.

Run Copilot **inside** the container, not a host process pointed at mounted
files. Provide a compatible CLI for the container's platform without requiring
the project to install Node for Autoreview. Preserve role sessions, instructions,
task files, retries and diagnostics; translate their paths. Give the run a
private Copilot home, not a mount of the operator's home or login state.

Require an explicit Copilot credential. Disable [token fallback](src/agent.ts)
in this mode and reject missing credentials or reuse of known forge tokens.
Token permissions remain the operator's responsibility. Pass it only to agent
invocations, never via command arguments, image layers, setup or check
environments. Do not forward forge credentials, Docker sockets or host homes.
Document the trust boundary rather than promising isolation from project code.

Exercise a fix, failed check, retry, push and verification on a newly added
line. Verify folder-relative checks, heavy gating, dry-run isolation, credential
separation with synthetic values and same-role session reuse. Stop in-container
processes on timeout or cancellation; killing the local CLI alone is not enough.
Confirm teardown on success, failure and cancellation within the existing
shutdown budget.

### Phase 4: Expose the opt-in in workflows

Add a default-off `devcontainer` input to [action.yml](action.yml) and an
explicit `--devcontainer` option to [add.sh](add.sh). Install the pinned Dev
Container CLI only for opted-in deliberation jobs. Honor `copilot-version`.
Keep the existing token and setup behavior for host users.

Update both [GitHub](templates/github.yml) and [Gitea](templates/gitea.yml)
generation. In container mode, require the dedicated secret and omit generated
host project installs such as `npm ci`. Preserve operator setup actions, PR
lookup, existing-file protection and [vendoring](src/add/vendor.ts). Explain
how to edit an existing workflow without regenerating it.

Test both generated modes on each forge, including a vendored action, a
lockfile project, a missing or shared credential and a lookup-only job. A
project file must not be able to turn on container mode by itself.

### Phase 5: Prove the complete lifecycle with Docker

Add `npm run test:devcontainer` and run it as a separate Linux job in
[Checks](.github/workflows/checks.yml). Use a repository-owned fixture, a
disposable origin, fake Copilot and no live tokens. Have lifecycle setup
install a fixture command available only inside the container. Require the
agents and a nested check to use it and see the same edit.

Verify exactly one environment per run, the pushed SHA and summary, no host
fallback, a clear pre-agent setup failure and no leaked resources after a
cancelled run. Run a host control with a broken declaration and no Docker
dependency. Demonstrate concurrent runs cannot reuse or remove each other's
containers. Publish the smoke command and expected results in the docs.

## Documentation pass

Update [README.md](README.md) with the optional-mode table, trust and credential
requirements, local and workflow examples, supported images and setup, migration
and troubleshooting. Record in [AGENTS.md](AGENTS.md) that projects own their
toolchains and operators select the runtime, so adding a language does not
require a new installer in the deliberation loop.

## Obstacles

- Phase 2: a Docker VM could not mount the system temporary directory. Use a
  private, disposable directory under the user's home on macOS and mount only
  its checkout and task subdirectories.
- Phase 3: npm rejected installation of a Linux binary on a different host OS.
  Fetch the platform's package with `npm pack` and extract the executable instead.

## Found bugs

None yet.
