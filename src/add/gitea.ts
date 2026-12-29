// Enable autoreview on a Gitea repository: write its workflow and config, create its
// labels, add the bot accounts as collaborators, and optionally store the user-level secrets.
import { join } from "node:path";
import { DEFAULTS } from "../config.ts";
import { Gitea } from "../gitea.ts";
import { findToken, type Remote } from "../remote.ts";
import { fill, guessConfig, projectSetup, template, writeConfig, writeNew } from "./files.ts";
import { ACTION, type AddOptions } from "./options.ts";
import { vendor } from "./vendor.ts";

const WORKFLOW = ".gitea/workflows/autoreview.yml";
const VENDORED = ".gitea/actions/autoreview";

/** Enable autoreview on a repository. Files that already exist are left alone. */
export async function addGitea(remote: Remote, options: AddOptions): Promise<void> {
  const { repo, log } = options;
  const token = await findToken(remote.url);
  if (!token) {
    throw new Error(`no token for ${remote.url}: set GITEA_TOKEN or log in with tea`);
  }
  const gitea = new Gitea({ ...remote, token, fetch: options.fetch });

  // The action: this repository's, or a copy inside the project
  const uses = options.vendor ? await vendor(repo, VENDORED) : `${ACTION}@${options.ref}`;
  if (options.vendor) {
    log(`copied the action to ${VENDORED}; rerun with --vendor to update it`);
  }

  // The workflow, with the project's setup when it uses npm
  await writeNew(join(repo, WORKFLOW), await renderGiteaWorkflow(options, uses), log);

  // The config, when there are checks to guess from the project's scripts
  await writeConfig(repo, await guessConfig(repo), log);

  // Labels, and the bots as collaborators (Gitea adds them without an invitation)
  const labels = [
    DEFAULTS.reviewLabel,
    DEFAULTS.fixLabel,
    DEFAULTS.deferLabel,
    DEFAULTS.decisionLabel,
  ];
  for (const label of labels) {
    await gitea.ensureLabel(label);
  }
  log(`labels ${labels.join(", ")} are ready`);
  for (const bot of [options.reviewer, options.fixer]) {
    if (await gitea.userExists(bot)) {
      await gitea.addCollaborator(bot);
      log(`${bot} can write to ${remote.owner}/${remote.repo}`);
    } else {
      log(
        `${bot} doesn't exist yet: create it, then run this again (both roles post as one identity until then)`,
      );
    }
  }

  // Secrets live on the user's account, so every repository of theirs can read them
  for (const [name, value] of Object.entries(options.secrets)) {
    if (!value) {
      continue;
    }
    try {
      await gitea.setUserSecret(name, value);
      log(`stored ${name} on your account`);
    } catch (error) {
      // A token without the user scope can do everything else, so explain rather than crash
      if (!/required=\[write:user\]/.test(String(error))) {
        throw error;
      }
      log(
        "your token can't store account secrets (it needs the write:user scope): " +
          "rerun with GITEA_TOKEN set to a token that has it, or add the secrets in Settings → Actions → Secrets",
      );
      return;
    }
  }
}

/** Render the Gitea Actions workflow for a repository. */
export async function renderGiteaWorkflow(
  options: Pick<AddOptions, "repo" | "runsOn" | "setupActions" | "devcontainer">,
  uses: string,
): Promise<string> {
  return fill(await template("gitea.yml"), {
    runsOn: options.runsOn,
    uses,
    ...(await projectSetup(options)),
  });
}
