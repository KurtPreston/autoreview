import type { Forge } from "./forge.ts";
import type { Checkout } from "./git.ts";

export interface Trigger {
  event?: string;
  sha?: string;
}

/**
 * Whether a push of autoreview's own commit started this run. Only pushes count: a label
 * or ready-for-review event on the same head still deliberates. Checks the commit that
 * triggered the event when known, rather than the current pull request head, so rerunning
 * a person's synchronize workflow after an earlier fix moved the branch still resumes.
 */
export async function ownPush(
  checkout: Checkout,
  head: string,
  trigger: Trigger = {
    event: process.env.AUTOREVIEW_EVENT,
    sha: process.env.AUTOREVIEW_EVENT_SHA,
  },
): Promise<boolean> {
  if (trigger.event !== "synchronize") {
    return false;
  }
  const commit = trigger.sha?.trim() || head;
  if (!(await checkout.hasCommit(commit))) {
    if (!/^[0-9a-f]{7,40}$/i.test(commit)) {
      return false;
    }
    try {
      await checkout.git("fetch", "--quiet", "origin", commit);
    } catch {
      return false;
    }
    if (!(await checkout.hasCommit(commit))) {
      return false;
    }
  }
  return checkout.isOwn(commit);
}

/**
 * Start the configured workflows on the head branch after a run pushed fixes. Pushes made
 * with a workflow's own token start no workflows, so checks would otherwise never see the
 * fixes. Re-reads the pull request first so a branch that moved after the last fix isn't
 * dispatched on someone else's commit. A failure is logged, not thrown: the fixes are
 * already pushed.
 */
export async function dispatchAfterPush(options: {
  forge: Forge;
  pr: number;
  head: string;
  workflows: string[];
  branch: string | undefined;
  log: (message: string) => void;
}): Promise<void> {
  const { forge, pr, head, workflows, branch, log } = options;
  if (workflows.length === 0 || !branch) {
    return;
  }
  if (!forge.dispatch) {
    log("this forge can't start workflows, so dispatch is skipped");
    return;
  }

  let current: string;
  try {
    current = (await forge.pullRequest(pr)).headSha;
  } catch (error) {
    log(`couldn't read pull request head, so dispatch is skipped: ${(error as Error).message}`);
    return;
  }
  if (current !== head) {
    log(`skipped dispatch: ${branch} moved from ${head.slice(0, 7)} to ${current.slice(0, 7)}`);
    return;
  }

  // Start each workflow in turn, carrying on past failures
  for (const workflow of workflows) {
    try {
      await forge.dispatch(workflow, branch);
      log(`started ${workflow} on ${branch}`);
    } catch (error) {
      log(`couldn't start ${workflow}: ${(error as Error).message}`);
    }
  }
}
