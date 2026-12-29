// Enable autoreview on a GitHub repository: write its workflow and config, and create its
// labels. Both roles post as the workflow's own token, so there are no bots or secrets.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_FILE, DEFAULTS } from "../config.ts";
import { ghAuthToken, githubApi, githubToken } from "../forges.ts";
import { GitHub } from "../github.ts";
import type { Remote } from "../remote.ts";
import {
  fill,
  guessConfig,
  nonEmpty,
  projectSetup,
  template,
  writeConfig,
  writeNew,
} from "./files.ts";
import { ACTION, type AddOptions } from "./options.ts";
import { vendor } from "./vendor.ts";

const WORKFLOWS = ".github/workflows";
const WORKFLOW = `${WORKFLOWS}/autoreview.yml`;
const VENDORED = ".github/actions/autoreview";

/** Enable autoreview on a GitHub repository. Files that already exist are left alone. */
export async function addGitHub(remote: Remote, options: AddOptions): Promise<void> {
  const { repo, log } = options;
  const token = githubToken(remote, { env: process.env, ghToken: ghAuthToken });
  if (!token) {
    throw new Error(`no token for ${remote.url}: set GITHUB_TOKEN or log in with gh`);
  }
  const github = new GitHub({
    ...githubApi(remote, {}),
    owner: remote.owner,
    repo: remote.repo,
    token,
    fetch: options.fetch,
  });

  // The action: this repository's, or a copy inside the project
  const uses = options.vendor
    ? await vendor(repo, VENDORED)
    : `${new URL(ACTION).pathname.slice(1)}@${options.ref}`;
  if (options.vendor) {
    log(`copied the action to ${VENDORED}; rerun with --vendor to update it`);
  }

  // Inspect the project's pull request workflows for workflow_run triggers and post-fix dispatch
  const { dispatch, workflows } = await inspectPrWorkflows(repo, log);

  // The workflow, with the project's setup when it uses npm
  await writeNew(join(repo, WORKFLOW), await renderGitHubWorkflow(options, uses, workflows), log);

  // The config, when there are checks to guess or workflows to start after a fix
  await writeConfig(repo, { ...(await guessConfig(repo)), ...nonEmpty({ dispatch }) }, log);

  // Labels; the workflow's token posts, so there are no bots or secrets to set up
  const labels = [
    DEFAULTS.reviewLabel,
    DEFAULTS.fixLabel,
    DEFAULTS.deferLabel,
    DEFAULTS.decisionLabel,
  ];
  for (const label of labels) {
    await github.ensureLabel(label);
  }
  log(`labels ${labels.join(", ")} are ready`);
  if (options.devcontainer) {
    log(
      "set COPILOT_GITHUB_TOKEN to a separate Copilot-only secret; check existing workflows manually",
    );
  } else if (Object.values(options.secrets).some(Boolean)) {
    log("GitHub needs no secrets: the workflow's own token posts, pushes and runs Copilot");
  }
}

/** Render the GitHub Actions workflow for a repository. */
export async function renderGitHubWorkflow(
  options: Pick<AddOptions, "repo" | "runsOn" | "setupActions" | "devcontainer">,
  uses: string,
  workflows: string[],
): Promise<string> {
  const workflowRun = workflows.length
    ? `  # A GitHub Actions CI workflow failed; GitHub suppresses check_suite for its own workflows\n` +
      `  workflow_run:\n` +
      `    workflows: [${workflows.map((name) => JSON.stringify(name)).join(", ")}]\n` +
      `    types: [completed]\n`
    : "";
  return fill(await template("github.yml"), {
    runsOn: options.runsOn,
    uses,
    workflowRun,
    ...(await projectSetup(options)),
    copilotPermission: options.devcontainer ? "" : "  copilot-requests: write\n",
    copilotToken: options.devcontainer
      ? "${{ secrets.COPILOT_GITHUB_TOKEN }}"
      : "${{ secrets.COPILOT_GITHUB_TOKEN || github.token }}",
  });
}

/**
 * Pull request workflows that can be started by hand, so autoreview can start them after
 * a fix (its pushes start none). Says which can't, since they won't see fixes.
 */
export async function guessDispatch(repo: string, log: AddOptions["log"]): Promise<string[]> {
  return (await inspectPrWorkflows(repo, log)).dispatch;
}

/**
 * Inspect pull request workflows for their display names (for workflow_run triggers) and
 * whether they accept workflow_dispatch (so autoreview can re-run them after pushing a fix).
 */
async function inspectPrWorkflows(
  repo: string,
  log: AddOptions["log"],
): Promise<{ dispatch: string[]; workflows: string[] }> {
  let files: string[];
  try {
    files = await readdir(join(repo, WORKFLOWS));
  } catch {
    return { dispatch: [], workflows: [] };
  }

  // Sort the project's pull request workflows by whether they take workflow_dispatch
  const dispatch: string[] = [];
  const missing: string[] = [];
  const workflows: string[] = [];
  for (const file of files.filter((name) => /\.ya?ml$/.test(name)).sort()) {
    const text = await readFile(join(repo, WORKFLOWS, file), "utf8");
    if (file === "autoreview.yml" || !/\bpull_request\b/.test(text)) {
      continue;
    }
    const nameMatch =
      /^name:\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#][^\r\n#]*?))\s*(?:#.*)?$/m.exec(text);
    const workflowName = (
      nameMatch?.[1] ??
      nameMatch?.[2] ??
      nameMatch?.[3] ??
      `${WORKFLOWS}/${file}`
    ).trim();
    if (!workflows.includes(workflowName)) {
      workflows.push(workflowName);
    }
    (/\bworkflow_dispatch\b/.test(text) ? dispatch : missing).push(file);
  }
  if (missing.length > 0) {
    log(
      `${missing.join(", ")} won't run on autoreview's fixes: add a workflow_dispatch trigger ` +
        `and list them in ${CONFIG_FILE}'s dispatch`,
    );
  }
  return { dispatch, workflows };
}
