import "./scratch.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, type Config } from "../src/config.ts";
import { Checkout } from "../src/git.ts";
import { compose } from "../src/markers.ts";
import { deliberate, type Agents, type Deliberation, type Outcome } from "../src/loop.ts";
import { followCheckout, MemoryForge, type Store } from "../src/memory.ts";
import { parseProcStat } from "../src/processes.ts";
import type { Answer, Review, Verification } from "../src/schemas.ts";

export const FILE = ["export function grow(n) {", "  return n * 2;", "}", ""].join("\n");

export function git(dir: string, ...args: string[]): string {
  // Name a bare repository with --git-dir, which works even when safe.bareRepository is explicit
  const target = dir.endsWith(".git") ? ["--git-dir", dir] : ["-C", dir];
  return execFileSync("git", [...target, ...args], { encoding: "utf8" }).trim();
}

/** Whether a process is still running, rather than gone or a zombie waiting to be reaped. */
export function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") {
      return false;
    }
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return !(parseProcStat(pid, stat)?.zombie ?? false);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code !== "ENOENT" && code !== "ESRCH";
    }
  }
  if (process.platform === "darwin") {
    try {
      const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
        encoding: "utf8",
      }).trim();
      return stat !== "" && !stat.startsWith("Z");
    } catch {
      return false;
    }
  }
  return true;
}

/** A bare origin, and a clone whose `ferns` branch adds `a.ts` over `main`. */
export function repository(): { origin: string; work: string } {
  const root = mkdtempSync(join(tmpdir(), "autoreview-loop-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "--quiet", origin, work]);
  git(work, "config", "user.name", "Test");
  git(work, "config", "user.email", "test@example.com");

  // main has a README; ferns adds the code under review
  writeFileSync(join(work, "README.md"), "hi\n");
  git(work, "add", "-A");
  git(work, "commit", "--quiet", "-m", "init");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/main");
  git(work, "checkout", "--quiet", "-b", "ferns");
  writeFileSync(join(work, "a.ts"), FILE);
  git(work, "add", "-A");
  git(work, "commit", "--quiet", "-m", "Add grow");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  git(work, "checkout", "--quiet", "--detach");
  return { origin, work };
}

/** Scripted answers, taken in order; each may act on the checkout first. */
export interface Script {
  review?: Review[];
  fix?: ((dir: string, task: string) => Answer)[];
  verify?: ((keys: string[], task: string) => Verification)[];
}

export interface Setup {
  store: Store;
  work: string;
  origin: string;
  calls: { review: number; fix: number; verify: number };
  /** Each review's task, as the reviewer saw it. */
  reviews: string[];
  /** The commands each fixer call was denied. */
  denied: string[][];
  /** The scripted agents, which a test may replace. */
  agents: Agents;
  run: (target?: string | Checkout) => Promise<Outcome>;
}

export function setup(
  script: Script,
  options: {
    config?: object;
    decisionMakers?: string[];
    seed?: (store: Store) => void;
    signal?: AbortSignal;
    fixCutoff?: AbortSignal;
    workSignal?: AbortSignal;
    /** Push nothing, with the diff following the checkout, as `--dry-run` does. */
    dryRun?: boolean;
    /** Read folder configs from the pull request's base, as `--trusted-config` does. */
    trustBase?: boolean;
    /** Optional wake-up reason, as `--reason` does. */
    reason?: string;
    /** Pre-fetched pull request revisions seeded into the checkout, as the CLI passes. */
    prepared?: Deliberation["prepared"];
    /** Prepare a project environment before deliberating, as `--devcontainer` does. */
    prepareEnvironment?: () => Promise<void>;
  } = {},
): Setup {
  const { origin, work } = repository();
  const store: Store = {
    pr: {
      number: 7,
      title: "Add grow",
      body: "",
      author: "kurt",
      draft: false,
      state: "open",
      labels: ["autoreview", "autofix"],
      headRef: "ferns",
      headBranch: "ferns",
      headSha: git(work, "rev-parse", "HEAD"),
      baseRef: "main",
      baseSha: git(work, "rev-parse", "main"),
    },
    diff: git(work, "diff", "main..ferns"),
    threads: [],
    comments: [],
    reviews: [],
    nextId: 1,
  };
  options.seed?.(store);

  // Scripted fixers must follow the active checkout if timeout recovery replaces it.
  let checkout: Checkout;
  const calls = { review: 0, fix: 0, verify: 0 };
  const reviews: string[] = [];
  const denied: string[][] = [];
  const agents: Agents = {
    review: async (task) => {
      reviews.push(task);
      return script.review?.[calls.review++] ?? { summary: "Looks fine.", findings: [] };
    },
    fix: async (task, deny = []) => {
      denied.push(deny);
      const step = script.fix?.[calls.fix++];
      assert.ok(step, "unexpected fixer call");
      return step(checkout.dir, task);
    },
    verify: async (task, keys) => {
      const step = script.verify?.[calls.verify++];
      assert.ok(step, "unexpected verifier call");
      return step(keys, task);
    },
  };

  const config: Config = parseConfig({ checks: ["true"], ...options.config });
  const run = (target: string | Checkout = work) => {
    checkout = typeof target === "string" ? new Checkout(target) : target;
    if (options.dryRun) {
      followCheckout(store, checkout);
    }
    return deliberate({
      number: 7,
      prepared: options.prepared,
      reason: options.reason,
      config,
      decisionMakers: options.decisionMakers,
      checkout,
      reviewer: new MemoryForge(store, "reviewer-bot"),
      fixer: new MemoryForge(store, "fixer-bot"),
      agents,
      prepareEnvironment: options.prepareEnvironment,
      usage: {},
      push: !options.dryRun,
      heavy: false,
      force: false,
      configSha: options.trustBase ? store.pr.baseSha : undefined,
      signal: options.signal,
      fixCutoff: options.fixCutoff,
      workSignal: options.workSignal,
      log: () => {},
    }).finally(() => checkout.close());
  };
  return { store, work, origin, calls, reviews, denied, agents, run };
}

export const finding = {
  path: "a.ts",
  line: 2,
  severity: "major" as const,
  body: "Doubling overflows.",
  forAuthor: false,
};
export const key = "a.ts:+2";

/** Edit a.ts in the checkout and answer with a fix. */
export function fix(text: string) {
  return (dir: string): Answer => {
    writeFileSync(join(dir, "a.ts"), FILE.replace("n * 2", text));
    return { action: "fix", body: "Guarded it.", commit: "Guard the doubling" };
  };
}
export const reply = (): Answer => ({ action: "reply", body: "It can't overflow here." });
export const verdict =
  (value: "resolved" | "follow-up" | "defer") =>
  (keys: string[]): Verification => ({
    threads: keys.map((k) => ({ key: k, verdict: value, body: `Verdict: ${value}.` })),
    findings: [],
  });

/** The author commits a new version of a.ts on the branch, and the pull request moves to it. */
export function authorCommits(setup: Setup, text: string): void {
  const { store, work } = setup;
  git(work, "checkout", "--quiet", "ferns");
  writeFileSync(join(work, "a.ts"), FILE.replace("n * 2", text));
  git(work, "commit", "--quiet", "-am", "Author's change");
  git(work, "checkout", "--quiet", "--detach");
  store.pr.headSha = git(work, "rev-parse", "HEAD");
  store.diff = git(work, "diff", "main...HEAD");
}

/** An open finding from an earlier review, on a.ts line 2. */
export function seedFinding(store: Store): void {
  store.threads.push({
    id: "2",
    key,
    path: "a.ts",
    line: 2,
    side: "new",
    resolved: false,
    comments: [
      {
        id: 2,
        author: "reviewer-bot",
        body: compose("x", "Overflow.", { role: "reviewer", kind: "finding" }),
        createdAt: "",
      },
    ],
  });
}
