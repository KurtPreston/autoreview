/** Agents backed by the Copilot CLI. */
import { randomUUID } from "node:crypto";
import { fixerPermissions, reviewerPermissions, runAgent } from "./agent.ts";
import type { Agents, Deliberation } from "./loop.ts";
import {
  SchemaError,
  validateAnswer,
  validateReview,
  validateVerification,
  type Verification,
} from "./schemas.ts";

/** Agents backed by the Copilot CLI, working in the checkout. */
export function copilotAgents({
  config,
  checkout,
  usage,
  log,
  signal,
}: Pick<Deliberation, "config" | "checkout" | "usage"> &
  Partial<Pick<Deliberation, "log" | "signal">>): Agents {
  const base = {
    cwd: checkout.dir,
    timeoutMs: config.agentTimeoutMinutes * 60_000,
    log,
    signal,
  };

  // Reuse one reviewer session across review, recheck and verify turns, and one fixer session
  // per logical key (such as a thread) so retries and follow-up rounds keep their context
  const reviewerSession = randomUUID();
  const fixerSessions = new Map<string, string>();
  const fixerSession = (key: string | undefined): string | undefined => {
    if (!key) {
      return undefined;
    }
    let id = fixerSessions.get(key);
    if (!id) {
      id = randomUUID();
      fixerSessions.set(key, id);
    }
    return id;
  };

  return {
    review: (task) =>
      runAgent(
        {
          ...base,
          name: "reviewer",
          role: config.reviewer,
          task,
          sessionId: reviewerSession,
          validate: validateReview,
          permissions: reviewerPermissions(),
        },
        usage,
      ),
    fix: (task, { deny, session } = {}) =>
      runAgent(
        {
          ...base,
          name: "fixer",
          role: config.fixer,
          task,
          sessionId: fixerSession(session),
          validate: validateAnswer,
          permissions: fixerPermissions(deny),
        },
        usage,
      ),
    verify: (task, keys) =>
      runAgent(
        {
          ...base,
          name: "verifier",
          role: config.reviewer,
          task,
          sessionId: reviewerSession,
          validate: (value) => covering(validateVerification(value), keys),
          permissions: reviewerPermissions(),
        },
        usage,
      ),
  };
}

/** Require a verdict for every thread, so a missing one is retried like any invalid answer. */
export function covering(verification: Verification, keys: string[]): Verification {
  const given = new Set(verification.threads.map((t) => t.key));
  const missing = keys.filter((key) => !given.has(key));
  if (missing.length > 0) {
    throw new SchemaError(`threads is missing verdicts for ${missing.join(", ")}`);
  }
  return { ...verification, threads: verification.threads.filter((t) => keys.includes(t.key)) };
}
