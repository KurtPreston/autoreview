/** Collect human decisions from forge identities, never from names in comment text. */
import type { Comment, PullRequest, Thread } from "./forge.ts";
import type { Run } from "./loop.ts";
import { plainText, readMarker } from "./markers.ts";
import { isHuman } from "./status.ts";

export function decisionMakers(value?: string): string[] {
  if (!value?.trim()) {
    return [];
  }
  const logins = value.split(",").map((login) => login.trim());
  if (logins.some((login) => !/^[\w.-]+$/.test(login))) {
    throw new Error("AUTOREVIEW_DECISION_MAKERS expects comma-separated account logins");
  }
  return logins;
}

function humanDecision(comment: Comment, accounts: Set<string>): boolean {
  return (
    isHuman(comment) && accounts.has(comment.author.toLowerCase()) && comment.body.trim() !== ""
  );
}

/** An explicit rejection settles only our own proposal, never someone else's thread. */
export async function collectDecisions(
  run: Run,
  pr: PullRequest,
  prefetched: { comments?: Comment[]; threads?: Thread[] } = {},
): Promise<{ settled: boolean; threads: Thread[] }> {
  const accounts = new Set(
    [pr.author, ...(run.decisionMakers ?? [])].map((login) => login.toLowerCase()),
  );
  const comments = prefetched.comments ?? (await run.reviewer.comments(run.number));
  const reviews = await run.reviewer.reviews(run.number);
  const decisions = [...comments, ...reviews]
    .filter((c) => humanDecision(c, accounts))
    .map((c) => ({
      where: "PR",
      author: c.author,
      body: c.body,
      createdAt: c.createdAt,
    }));
  const threads = prefetched.threads ?? (await run.reviewer.threads(run.number));
  let changed = false;
  for (const thread of threads) {
    const first = thread.comments[0];
    for (const c of thread.comments.filter((c) => humanDecision(c, accounts))) {
      decisions.push({
        where: thread.key,
        author: c.author,
        body: c.body,
        createdAt: c.createdAt,
        ...(c !== first && { respondingTo: plainText(first.body) }),
      });
    }
    const marker = readMarker(first.body);
    if (
      !run.roles.review ||
      marker?.role !== "reviewer" ||
      marker.kind !== "finding" ||
      !authorClosed(thread, accounts)
    ) {
      continue;
    }
    run.accepted.add(thread.id);
    if (!thread.resolved) {
      await run.reviewer.resolve(thread);
      thread.resolved = true;
      changed = true;
    }
  }
  decisions.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  run.authorComments = decisions.length ? JSON.stringify(decisions) : "";
  return { settled: changed, threads };
}

function authorClosed(thread: Thread, accounts: Set<string>): boolean {
  const last = thread.comments.at(-1);
  if (!last || !humanDecision(last, accounts)) {
    return false;
  }
  return (
    /^works as intended[.!]?$/i.test(last.body.trim()) ||
    (thread.resolved && thread.resolvedBy?.toLowerCase() === last.author.toLowerCase())
  );
}
