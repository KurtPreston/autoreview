/** Agents backed by the Copilot CLI. */
import { randomUUID } from "node:crypto";
import { AgentTimeoutError, fixerPermissions, reviewerPermissions, runAgent } from "./agent.ts";
import type { Agents, Deliberation } from "./loop.ts";
import {
  SchemaError,
  validateAnswer,
  validateTurn,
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
  const base = () => ({
    cwd: checkout.dir,
    env: checkout.env(),
    execution: checkout.execution,
    timeoutMs: config.agentTimeoutMinutes * 60_000,
    log,
    signal,
  });

  // Reuse one session per role across the run so follow-up turns and retries keep their context
  const reviewerSession = randomUUID();
  let fixerSession = randomUUID();

  return {
    review: (task) =>
      runAgent(
        {
          ...base(),
          name: "reviewer",
          role: config.reviewer,
          task,
          sessionId: reviewerSession,
          validate: validateReview,
          permissions: reviewerPermissions(),
        },
        usage,
      ),
    fix: async (task, deny, scope) => {
      try {
        return await runAgent(
          {
            ...base(),
            name: "fixer",
            role: config.fixer,
            task,
            sessionId: fixerSession,
            validate: scope ? (value) => validateTurn(value, scope) : validateAnswer,
            permissions: fixerPermissions(deny),
          },
          usage,
        );
      } catch (error) {
        // Don't resume a killed turn that still expects its partial edits to exist.
        if (error instanceof AgentTimeoutError) {
          fixerSession = randomUUID();
        }
        throw error;
      }
    },
    verify: (task, keys) =>
      runAgent(
        {
          ...base(),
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
