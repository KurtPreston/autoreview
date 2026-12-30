#!/usr/bin/env node
// A stand-in for the Copilot CLI in tests.
// Plays back answers from the JSON list in $FAKE_COPILOT (one per call, counted in a
// state file beside it), writing any files a step lists first, and appends each call's
// arguments and cwd to $FAKE_COPILOT.log.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import assert from "node:assert/strict";

if (process.argv[2] === "--version") {
  process.exit(0);
}
if (process.argv[2] === "--check") {
  assert.equal(process.env.COPILOT_GITHUB_TOKEN, undefined);
  const expected = readFileSync("value", "utf8");
  assert.ok(readFileSync("../a.ts", "utf8").includes(expected));
  process.exit(0);
}
if (process.env.FAKE_COPILOT === "/tmp/autoreview/steps.json") {
  assert.equal(process.env.COPILOT_GITHUB_TOKEN, "synthetic-copilot");
  assert.equal(process.env.GITHUB_TOKEN, undefined);
  assert.equal(process.env.COPILOT_HOME, "/tmp/autoreview-home");
}

interface DetachedWrite {
  delayMs: number;
  files: Record<string, string>;
  /** Record the detached child's PID here as soon as it starts. */
  pidFile?: string;
  /** Keep the CLI's stdout/stderr pipes open instead of ignoring stdio. */
  inheritStdio?: boolean;
  /** Run with an empty environment so the child carries no inherited env markers. */
  clearEnv?: boolean;
  /** Reparent the delayed writer through an intermediate child that exits immediately. */
  doubleFork?: boolean;
}

interface Step {
  stdout?: string;
  exit?: number;
  sleepMs?: number;
  /** Files to write, relative to the working directory, as a fixer's edits. */
  write?: Record<string, string>;
  /** Files to stage with `git add` after writing, as when resolving a merge conflict. */
  stage?: string[];
  /** Spawn a detached child in its own process group that writes files after a delay. */
  detachedWrite?: DetachedWrite;
}

// Find this call's step
const script = process.env.FAKE_COPILOT ?? "";
const steps = JSON.parse(readFileSync(script, "utf8")) as Step[];
const counter = `${script}.count`;
const index = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
writeFileSync(counter, String(index + 1));
appendFileSync(
  `${script}.log`,
  `${JSON.stringify({
    args: process.argv.slice(2),
    cwd: process.cwd(),
    workspace: process.env.GITHUB_WORKSPACE,
    task: taskText(),
  })}\n`,
);

/** The task file the prompt points at, read before the runner deletes it. */
function taskText(): string {
  const path = /Your task is in (\S+)\./.exec(process.argv[3] ?? "")?.[1];
  return path ? readFileSync(path, "utf8") : "";
}

// Edit files, optionally stage or spawn a detached child, then answer after an optional pause
const step = steps[Math.min(index, steps.length - 1)];
for (const [path, text] of Object.entries(step.write ?? {})) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
if (step.stage?.length) {
  execFileSync("git", ["add", "--", ...step.stage]);
}
if (step.detachedWrite) {
  spawnDetachedWriter(step.detachedWrite);
}
setTimeout(() => {
  process.stdout.write(step.stdout ?? "");
  process.exit(step.exit ?? 0);
}, step.sleepMs ?? 0);

function spawnDetachedWriter(spec: DetachedWrite): void {
  const stdio = spec.inheritStdio ? "inherit" : "ignore";
  const writerScript = [
    'const fs = require("node:fs");',
    "const spec = JSON.parse(process.argv[1]);",
    "if (spec.pidFile) { fs.writeFileSync(spec.pidFile, String(process.pid)); }",
    "setTimeout(() => {",
    "  for (const [path, text] of Object.entries(spec.files)) { fs.writeFileSync(path, text); }",
    "}, spec.delayMs);",
  ].join("\n");
  const script = spec.doubleFork
    ? [
        'const { spawn } = require("node:child_process");',
        "const child = spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], {",
        "  detached: true,",
        `  stdio: ${JSON.stringify(stdio)},`,
        "  env: process.env,",
        "});",
        "child.unref();",
      ].join("\n")
    : writerScript;
  const args = spec.doubleFork
    ? ["-e", script, writerScript, JSON.stringify(spec)]
    : ["-e", script, JSON.stringify(spec)];
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio,
    env: spec.clearEnv ? {} : process.env,
  });
  child.unref();
}
