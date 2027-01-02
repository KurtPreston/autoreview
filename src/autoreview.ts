#!/usr/bin/env -S node --use-system-ca
// Command line for autoreview: two agents deliberate a pull request.
// `run` deliberates one pull request; `threads` lists its review threads (read-only).
import { execFileSync } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { timeBudget } from "./budget.ts";
import { loadConfig, loadConfigAt, loadConfigFile } from "./config.ts";
import { decisionMakers } from "./decisions.ts";
import { Checkout, type PushAuth } from "./git.ts";
import { forgeKind, forges } from "./forges.ts";
import { copilotAgents, deliberate } from "./loop.ts";
import { followCheckout, MemoryForge, snapshot, type Store } from "./memory.ts";
import { githubAppPushAuth, PUSH_APP_ENV } from "./push-app.ts";
import { parseRemote, type Remote } from "./remote.ts";
import { dispatchAfterPush, ownPush } from "./trigger.ts";
import { wakeConflicts, workflowFile } from "./wake.ts";
import { projectWorkspace } from "./workspace.ts";
import type { DevContainer } from "./devcontainer.ts";

const USAGE = `usage:
  autoreview run --pr <n> [--repo <dir>] [--checkout <dir>] [--dry-run] [--heavy] [--force]
                 [--trusted-config | --devcontainer] [--config <file>] [--notice <text>]
                 [--reason <text>] [--fix-minutes <n> --work-minutes <n>]
  autoreview wake [--base <branch>] [--workflow <file>] [--repo <dir>] [--checkout <dir>]
                  [--dry-run] [--config <file>]
  autoreview threads --pr <n> [--repo <dir>]

  --repo      a clone of the repository (default: .), whose origin names the server
  --checkout  deliberate in this checkout (CI); otherwise a temporary worktree of --repo
  --base      updated base branch to check for conflicting pull requests (default: GITHUB_REF_NAME)
  --workflow  workflow file to dispatch on conflict (default: from GITHUB_WORKFLOW_REF or autoreview.yml)
  --dry-run   print what would be posted or dispatched, and push nothing
  --heavy     also run heavyChecks: the machine can afford them
  --force     deliberate even without a label (as both roles), or on a closed pull request
  --devcontainer
              require the trusted head's dev container for agents and checks
  --trusted-config
              read .autoreview.json files from the pull request's base, not its head, so
              the pull request can't change the commands run on its behalf
  --config    use this file as the root config, instead of the repository's
  --notice    post this text once on the pull request, such as who runs autoreview and why
  --reason    optional wake-up reason, such as "conflict" for a merge-conflict dispatch
  --fix-minutes, --work-minutes
              stop starting fixes, then stop agent calls and checks (set both; default unlimited)

Tokens: AUTOREVIEW_REVIEWER_TOKEN and AUTOREVIEW_FIXER_TOKEN post as two
identities. Otherwise one identity posts as both: on GitHub, GITHUB_TOKEN, GH_TOKEN
or gh's login; on Gitea, GITEA_TOKEN or tea's login. AUTOREVIEW_FORGE=github|gitea
overrides which forge the origin is taken to be.`;

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      pr: { type: "string" },
      base: { type: "string" },
      workflow: { type: "string" },
      repo: { type: "string", default: "." },
      checkout: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      heavy: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      devcontainer: { type: "boolean", default: false },
      "trusted-config": { type: "boolean", default: false },
      config: { type: "string" },
      notice: { type: "string" },
      reason: { type: "string" },
      "fix-minutes": { type: "string" },
      "work-minutes": { type: "string" },
    },
  });

  // Validate command and its required target
  const [command] = positionals;
  if (command === "wake") {
    const base = values.base?.trim() || process.env.GITHUB_REF_NAME?.trim();
    if (!base) {
      console.error(USAGE);
      process.exit(2);
    }
    const remote = findRemote(values.repo);
    const { fixer } = await forges(remote);
    const checkout = new Checkout(values.checkout ?? values.repo);
    const config = values.config ? await loadConfigFile(values.config) : undefined;
    const log = (message: string) => console.error(`autoreview: ${message}`);
    await wakeConflicts({
      forge: fixer,
      checkout,
      base,
      workflow: values.workflow?.trim() || workflowFile(process.env.GITHUB_WORKFLOW_REF),
      config,
      dryRun: values["dry-run"],
      log,
    });
    return;
  }

  // Every other command works on one pull request
  const pr = Number(values.pr);
  if (!["run", "threads"].includes(command) || !Number.isInteger(pr)) {
    console.error(USAGE);
    process.exit(2);
  }
  if (values.devcontainer && values["trusted-config"]) {
    throw new Error("--devcontainer runs PR setup and cannot be used with --trusted-config");
  }
  const { fixCutoff, workCutoff } = timeBudget({
    fixMinutes: values["fix-minutes"],
    workMinutes: values["work-minutes"],
    startedAt: process.env.AUTOREVIEW_STARTED_AT,
  });
  const remote = findRemote(values.repo);
  const { reviewer, fixer, usesToken: forgeUsesToken } = await forges(remote);

  // Listing threads only reads
  if (command === "threads") {
    for (const thread of await reviewer.threads(pr)) {
      console.log(`${thread.key}${thread.resolved ? " (resolved)" : ""}`);
      for (const comment of thread.comments) {
        console.log(`  ${comment.author}: ${comment.body.split("\n")[0]}`);
      }
    }
    return;
  }

  // Parse optional GitHub App push credentials up front and strip them from process.env so
  // neither agents nor host check commands can inherit the private key.
  const log = (message: string) => console.error(`autoreview: ${message}`);
  const pushAppValues = PUSH_APP_ENV.map((name) => process.env[name]?.trim()).filter(
    (value): value is string => Boolean(value),
  );
  const pushAuth = githubAppPushAuth(remote, { log });
  for (const name of PUSH_APP_ENV) {
    delete process.env[name];
  }
  const usesToken = (candidate: string) =>
    forgeUsesToken(candidate) || pushAppValues.includes(candidate);

  // A dry run plays the deliberation against a copy of the pull request in memory
  const dryRun = values["dry-run"];
  let roles = { reviewer, fixer };
  let store: Store | undefined;
  if (dryRun) {
    store = await snapshot(reviewer, pr);
    store.onWrite = (author, action, detail) => console.log(`\n── ${author}: ${action}\n${detail}`);
    roles = {
      reviewer: new MemoryForge(store, await reviewer.login()),
      fixer: new MemoryForge(store, await fixer.login()),
    };
  }

  // Fetch the head through its pull ref, which exists even if the branch is gone
  const head = await roles.reviewer.pullRequest(pr);
  const source = new Checkout(values.checkout ?? values.repo, undefined, { pushAuth });
  await source.git(
    "fetch",
    "--quiet",
    "origin",
    `+refs/pull/${pr}/head:refs/remotes/origin/pull/${pr}`,
  );

  // A run started by autoreview's own push has nothing to do. Check on the source checkout
  // before creating any disposable workspace, which has no origin and only the head's history.
  if (await ownPush(source, head.headSha)) {
    log("skipped, since autoreview's own push started this run");
    return;
  }

  // Deliberate in a checkout at the pull request's head
  const { checkout, cleanup, container } = await prepare({
    source,
    detachInPlace: values.checkout !== undefined,
    sha: head.headSha,
    baseRef: head.baseRef,
    baseSha: head.baseSha,
    devcontainer: values.devcontainer,
    pushAuth,
  });
  // A dry run's fixes are committed but never pushed, so its diff follows the checkout
  if (store) {
    followCheckout(store, checkout);
  }
  let closeError: unknown;
  let cleanupError: unknown;
  let primaryError: unknown;
  try {
    // Configs come from the operator's file, the base, or the head, in that order of trust
    const trusted = values["trusted-config"];
    if (trusted && !(await checkout.hasCommit(head.baseSha))) {
      await checkout.git("fetch", "--quiet", "origin", head.baseSha);
    }
    const config = values.config
      ? await loadConfigFile(values.config)
      : trusted
        ? await loadConfigAt(checkout, head.baseSha)
        : await loadConfig(checkout.dir);

    const usage = {};
    const outcome = await untilStopped(async (signal) => {
      const workSignal = workCutoff ? AbortSignal.any([signal, workCutoff]) : signal;
      try {
        return await deliberate({
          number: pr,
          prepared: {
            headSha: head.headSha,
            baseRef: head.baseRef,
            baseSha: head.baseSha,
          },
          reason: values.reason || undefined,
          decisionMakers: decisionMakers(process.env.AUTOREVIEW_DECISION_MAKERS),
          config,
          checkout,
          ...roles,
          agents: copilotAgents({ config, checkout, usage, log, signal: workSignal }),
          prepareEnvironment: container
            ? () => container.start(checkout, { signal: workSignal, log, usesToken })
            : undefined,
          usage,
          push: !dryRun,
          heavy: values.heavy,
          force: values.force,
          configSha: trusted ? head.baseSha : undefined,
          link: runLink(remote),
          notice: values.notice,
          signal,
          fixCutoff,
          workSignal,
          stopGraceMs: STOP_GRACE_MS - 1000,
          log,
        });
      } finally {
        if (container) {
          try {
            await container.close();
          } catch (error) {
            closeError = error;
          }
        }
      }
    });
    log(JSON.stringify(outcome));

    // Dispatch once for the final head, never for a branch that moved under us.
    // Skip dispatch when pushing via a GitHub App, since those pushes trigger pull_request
    // workflows directly and a competing workflow_dispatch could cancel them.
    const pushed = outcome.commits.at(-1);
    if (outcome.stopped) {
      process.exitCode = 1;
    } else if (!dryRun && pushed) {
      if (pushAuth) {
        if (config.dispatch.length > 0) {
          log("skipped dispatch, since push-app pushes trigger pull_request workflows directly");
        }
      } else {
        await dispatchAfterPush({
          forge: roles.fixer,
          pr,
          head: pushed,
          workflows: config.dispatch,
          branch: head.headBranch,
          log,
        });
      }
    }
    if (closeError !== undefined) {
      throw closeError;
    }
  } catch (error) {
    primaryError = error;
    if (closeError !== undefined && closeError !== error) {
      log(`dev container cleanup failed: ${errorMessage(closeError)}`);
    }
    throw error;
  } finally {
    try {
      await cleanup();
    } catch (error) {
      if (primaryError !== undefined) {
        log(`workspace cleanup failed: ${errorMessage(error)}`);
      } else {
        cleanupError = error;
      }
    }
  }
  if (cleanupError !== undefined) {
    throw cleanupError;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** How long a cancelled run has to wind down before the process exits. */
const STOP_GRACE_MS = 5000;

/**
 * Run work that stops when the job is cancelled or times out: the runner sends SIGINT, then
 * SIGTERM. The work gets a moment to stop what it started and mark its commit status, then
 * the process exits.
 */
async function untilStopped<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const handlers = (["SIGINT", "SIGTERM"] as const).map((name) => {
    const handler = () => {
      stop.abort(new Error(`cancelled by ${name}`));
      setTimeout(() => process.exit(name === "SIGINT" ? 130 : 143), STOP_GRACE_MS).unref();
    };
    process.once(name, handler);
    return [name, handler] as const;
  });
  try {
    return await work(stop.signal);
  } finally {
    for (const [name, handler] of handlers) {
      process.off(name, handler);
    }
  }
}

/** The GitHub Actions run this is, for the commit status to link to. */
function runLink(remote: Remote): string | undefined {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: name, GITHUB_RUN_ID: id } = process.env;
  if (forgeKind(remote) !== "github" || !server || !name || !id) {
    return undefined;
  }
  return `${server.replace(/\/$/, "")}/${name}/actions/runs/${id}`;
}

/** The repository's server and name: from the CI environment, or the clone's origin. */
function findRemote(repo: string): Remote {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: name } = process.env;
  if (server && name) {
    const [owner, repoName] = name.split("/");
    return { url: server.replace(/\/$/, ""), owner, repo: repoName };
  }
  const origin = execFileSync("git", ["-C", repo, "remote", "get-url", "origin"], {
    encoding: "utf8",
  }).trim();
  return parseRemote(origin);
}

/**
 * A clean checkout at the head: a disposable workspace for a dev container, the given checkout
 * (CI) moved to the head, or a temporary worktree of the clone, removed afterwards.
 */
async function prepare(options: {
  source: Checkout;
  detachInPlace: boolean;
  sha: string;
  baseRef: string;
  baseSha: string;
  devcontainer: boolean;
  pushAuth?: PushAuth;
}): Promise<{ checkout: Checkout; cleanup: () => Promise<void>; container?: DevContainer }> {
  const { source, detachInPlace, sha, baseRef, baseSha, pushAuth } = options;
  await ensureBaseCommit({ source, baseRef, baseSha, sha });
  if (options.devcontainer) {
    return projectWorkspace(source, sha, baseSha);
  } else if (detachInPlace) {
    await source.git("checkout", "--quiet", "--detach", sha);
    return { checkout: source, cleanup: () => source.close() };
  }

  // Locally, never touch the user's own checkout
  const worktree = join(await mkdtemp(join(tmpdir(), "autoreview-checkout-")), "repo");
  await source.git("worktree", "add", "--quiet", "--detach", worktree, sha);
  const checkout = new Checkout(worktree, undefined, { pushAuth });
  return {
    checkout,
    cleanup: async () => {
      try {
        await checkout.close();
      } finally {
        await source.git("worktree", "remove", "--force", worktree);
      }
    },
  };
}

/** Ensure the live base commit is in `source`, fetching the base branch ref before falling back to raw SHA. */
async function ensureBaseCommit(options: {
  source: Checkout;
  baseRef: string;
  baseSha: string;
  sha: string;
}): Promise<void> {
  const { source, baseRef, baseSha, sha } = options;
  if (!baseSha || baseSha === sha || (await source.hasCommit(baseSha))) {
    return;
  }
  if (baseRef) {
    try {
      await source.git(
        "fetch",
        "--quiet",
        "origin",
        `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`,
      );
    } catch {
      // Fall through to exact-SHA fetch if the branch ref could not be fetched
    }
  }
  if (!(await source.hasCommit(baseSha))) {
    await source.git("fetch", "--quiet", "origin", baseSha);
  }
}

await main();
