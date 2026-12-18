#!/usr/bin/env node
// A stand-in for the Copilot CLI in tests.
// Plays back answers from the JSON list in $FAKE_COPILOT (one per call, counted in a
// state file beside it), writing any files a step lists first, and appends each call's
// arguments and cwd to $FAKE_COPILOT.log.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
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

interface Step {
  stdout?: string;
  exit?: number;
  sleepMs?: number;
  /** Files to write, relative to the working directory, as a fixer's edits. */
  write?: Record<string, string>;
}

// Find this call's step
const script = process.env.FAKE_COPILOT ?? "";
const steps = JSON.parse(readFileSync(script, "utf8")) as Step[];
const counter = `${script}.count`;
const index = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
writeFileSync(counter, String(index + 1));
appendFileSync(
  `${script}.log`,
  `${JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), task: taskText() })}\n`,
);

/** The task file the prompt points at, read before the runner deletes it. */
function taskText(): string {
  const path = /Your task is in (\S+)\./.exec(process.argv[3] ?? "")?.[1];
  return path ? readFileSync(path, "utf8") : "";
}

// Edit files, then answer after an optional pause
const step = steps[Math.min(index, steps.length - 1)];
for (const [path, text] of Object.entries(step.write ?? {})) {
  writeFileSync(path, text);
}
setTimeout(() => {
  process.stdout.write(step.stdout ?? "");
  process.exit(step.exit ?? 0);
}, step.sleepMs ?? 0);
