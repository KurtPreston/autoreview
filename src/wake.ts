/** Wake autofix pull requests that conflict with a newly updated base branch. */
import { loadConfigAt, type Config } from "./config.ts";
import { checkConflicts } from "./conflict.ts";
import type { Forge, PullRequest } from "./forge.ts";
import { resolveCommit, type Checkout } from "./git.ts";

export type WakeConfig = Pick<Config, "fixConflicts" | "fixLabel" | "deferLabel" | "waitForStack">;

export interface WakeOptions {
  forge: Forge;
  checkout: Checkout;
  base: string;
  workflow: string;
  /** Fixed config override (from `--config`); when omitted, each PR's head config is read. */
  config?: WakeConfig;
  dryRun?: boolean;
  log: (message: string) => void;
}

/**
 * Extract the workflow file name from a GitHub/Gitea `GITHUB_WORKFLOW_REF` such as
 * `owner/repo/.github/workflows/autoreview.yml@refs/heads/main`, falling back to `autoreview.yml`.
 */
export function workflowFile(ref: string | undefined): string {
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
  if (config && !config.fixConflicts) {
    log("merge conflict wake-up is disabled (fixConflicts: false)");
    return [];
  } else if (!forge.openPullRequests || !forge.dispatch) {
    log("this forge can't list or dispatch pull requests, so conflict wake-up is skipped");
    return [];
  }

  // Filter open pull requests targeting base down to same-repo labelled PRs (and fixed-config
  // label requirements when an operator config override was provided)
  const candidates = (await forge.openPullRequests(base)).filter(
    (pr) =>
      pr.state === "open" &&
      pr.headBranch !== undefined &&
      pr.labels.length > 0 &&
      (!config || (pr.labels.includes(config.fixLabel) && !pr.labels.includes(config.deferLabel))),
  );
  if (candidates.length === 0) {
    log(
      config
        ? `no eligible ${config.fixLabel} pull requests targeting ${base}`
        : `no eligible pull requests targeting ${base}`,
    );
    return [];
  }

  // Ensure the base branch tip is present locally before running read-only merge-tree checks
  const baseSha = candidates[0].baseSha || (await checkout.git("rev-parse", "HEAD")).trim();
  if (!(await checkout.hasCommit(baseSha))) {
    await checkout.git("fetch", "--quiet", "origin", baseSha);
  }

  // Cache the stack parent check for `base` across candidates that enable waitForStack
  let stackParentChecked = false;
  let stackParentId: number | undefined;
  const stackParent = async (pr: PullRequest): Promise<number | undefined> => {
    if (!stackParentChecked) {
      stackParentId = await forge.stackParent(pr);
      stackParentChecked = true;
    }
    return stackParentId;
  };

  // Check each candidate and dispatch conflict wake-ups independently so one error won't block the rest
  const woken: number[] = [];
  for (const pr of candidates) {
    try {
      const pullRef = `refs/remotes/origin/pull/${pr.number}`;
      await checkout.git("fetch", "--quiet", "origin", `+refs/pull/${pr.number}/head:${pullRef}`);
      const headSha = await resolveCommit(checkout.dir, pullRef);

      const prConfig = config ?? (await loadConfigAt(checkout, headSha));
      if (
        !prConfig.fixConflicts ||
        !pr.labels.includes(prConfig.fixLabel) ||
        pr.labels.includes(prConfig.deferLabel)
      ) {
        continue;
      }
      if (prConfig.waitForStack) {
        const parent = await stackParent(pr);
        if (parent !== undefined) {
          log(`skipping #${pr.number}: ${base} is still open as #${parent}`);
          continue;
        }
      }

      const mergeability = await checkConflicts(checkout, { headSha, baseSha, baseRef: base });
      if (mergeability.status === "clean") {
        continue;
      } else if (mergeability.status === "unknown") {
        log(`skipping #${pr.number}: ${mergeability.reason}`);
        continue;
      }

      const count = `${mergeability.paths.length} file${mergeability.paths.length === 1 ? "" : "s"}`;
      if (dryRun) {
        log(`[dry-run] would dispatch ${workflow} on ${base} for #${pr.number} (${count})`);
        woken.push(pr.number);
        continue;
      }
      await forge.dispatch(workflow, base, { pr: String(pr.number), reason: "conflict" });
      log(`dispatched ${workflow} on ${base} for #${pr.number} (${count})`);
      woken.push(pr.number);
    } catch (error) {
      log(`skipping #${pr.number}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return woken;
}
