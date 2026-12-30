/** Wake autofix pull requests that conflict with a newly updated base branch. */
import type { Config } from "./config.ts";
import type { Forge, PullRequest } from "./forge.ts";
import type { Checkout } from "./git.ts";

export interface WakeOptions {
  forge: Forge;
  checkout: Checkout;
  base: string;
  workflow: string;
  config: Pick<Config, "fixConflicts" | "fixLabel" | "deferLabel" | "waitForStack">;
  dryRun?: boolean;
  log: (message: string) => void;
}

/**
 * Extract the workflow file name from a GitHub/Gitea `GITHUB_WORKFLOW_REF` such as
 * `owner/repo/.github/workflows/autoreview.yml@refs/heads/main`, falling back to `autoreview.yml`.
 */
export function workflowFile(ref = process.env.GITHUB_WORKFLOW_REF): string {
  const path = ref?.split("@")[0] ?? "";
  const match = /(?:^|\/)\.(?:github|gitea)\/workflows\/([^/]+)$/.exec(path);
  return match?.[1] ?? "autoreview.yml";
}

/**
 * Find open autofix pull requests targeting `base` that conflict with it, and dispatch the
 * autoreview workflow for each one with `reason: "conflict"`. Returns the dispatched PR numbers.
 */
export async function wakeConflicts(options: WakeOptions): Promise<number[]> {
  const { forge, checkout, base, workflow, config, dryRun = false, log } = options;
  if (!config.fixConflicts) {
    log("merge conflict wake-up is disabled (fixConflicts: false)");
    return [];
  } else if (!forge.openPullRequests || !forge.dispatch) {
    log("this forge can't list or dispatch pull requests, so conflict wake-up is skipped");
    return [];
  }

  // Filter open pull requests targeting base down to same-repo autofix PRs without deferLabel
  const candidates = (await forge.openPullRequests(base)).filter(
    (pr) =>
      pr.state === "open" &&
      pr.headBranch !== undefined &&
      pr.labels.includes(config.fixLabel) &&
      !pr.labels.includes(config.deferLabel),
  );
  if (candidates.length === 0) {
    log(`no eligible ${config.fixLabel} pull requests targeting ${base}`);
    return [];
  }

  // Stacked pull requests wait until their parent merges, so skip when base is itself an open PR
  if (config.waitForStack) {
    const parent = await forge.stackParent(candidates[0]);
    if (parent !== undefined) {
      log(`skipping conflict wake-up: ${base} is still open as #${parent}`);
      return [];
    }
  }

  // Ensure the base branch tip is present locally before running read-only merge-tree checks
  const baseSha = candidates[0].baseSha || (await checkout.git("rev-parse", "HEAD")).trim();
  if (!(await checkout.hasCommit(baseSha))) {
    await checkout.git("fetch", "--quiet", "origin", baseSha);
  }

  // Check each candidate and dispatch conflict wake-ups independently so one error won't block the rest
  const woken: number[] = [];
  for (const pr of candidates) {
    const conflicts = await conflictingPaths({ checkout, pr, base, baseSha, log });
    if (conflicts.length === 0) {
      continue;
    }
    const count = `${conflicts.length} file${conflicts.length === 1 ? "" : "s"}`;
    if (dryRun) {
      log(`[dry-run] would dispatch ${workflow} on ${base} for #${pr.number} (${count})`);
      woken.push(pr.number);
      continue;
    }
    try {
      await forge.dispatch(workflow, base, { pr: String(pr.number), reason: "conflict" });
      log(`dispatched ${workflow} on ${base} for #${pr.number} (${count})`);
      woken.push(pr.number);
    } catch (error) {
      log(`couldn't dispatch ${workflow} for #${pr.number}: ${(error as Error).message}`);
    }
  }
  return woken;
}

/** Fetch a pull request's head and return any paths that conflict when merging `baseSha` into it. */
async function conflictingPaths(options: {
  checkout: Checkout;
  pr: PullRequest;
  base: string;
  baseSha: string;
  log: (message: string) => void;
}): Promise<string[]> {
  const { checkout, pr, base, baseSha, log } = options;
  try {
    await checkout.git(
      "fetch",
      "--quiet",
      "origin",
      `+refs/pull/${pr.number}/head:refs/remotes/origin/pull/${pr.number}`,
    );
  } catch (error) {
    log(`skipping #${pr.number}: couldn't fetch head (${(error as Error).message})`);
    return [];
  }
  if (!(await checkout.hasCommit(pr.headSha))) {
    log(`skipping #${pr.number}: head ${pr.headSha.slice(0, 7)} is not in the checkout`);
    return [];
  } else if (await checkout.isAncestor(baseSha, pr.headSha)) {
    return [];
  } else if (!(await checkout.mergeBase(pr.headSha, baseSha))) {
    log(`skipping #${pr.number}: no common merge base with ${base}`);
    return [];
  }
  const paths = await checkout.conflictingFiles(pr.headSha, baseSha);
  if (paths === undefined) {
    log(`skipping #${pr.number}: couldn't determine mergeability against ${base}`);
    return [];
  }
  return paths;
}
