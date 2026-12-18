import "./scratch.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DevContainer } from "../src/devcontainer.ts";
import { copilotToken } from "../src/container-copilot.ts";
import { Checkout } from "../src/git.ts";
import { projectWorkspace } from "../src/workspace.ts";
import { git, repository } from "./harness.ts";

test("container authentication rejects implicit, shared and locally resolved forge tokens", () => {
  const usesToken = (value: string) => value === "local-forge";
  process.env.GITHUB_TOKEN = "workflow";
  for (const value of ["", "workflow", "local-forge"]) {
    process.env.COPILOT_GITHUB_TOKEN = value;
    assert.throws(() => copilotToken(usesToken), /separate Copilot-only/);
  }
});

test("a disposable checkout pushes via the host without sharing its origin or moving its HEAD", async (t) => {
  const { work, origin } = repository();
  const source = new Checkout(work);
  const head = await source.head();
  const { checkout, cleanup } = await projectWorkspace(source, head);
  t.after(cleanup);
  assert.equal(await checkout.head(), head);
  assert.equal(await checkout.git("remote"), "");
  assert.equal(await checkout.git("log", "--oneline"), await source.git("log", "--oneline"));
  writeFileSync(join(checkout.dir, "new"), "fix");
  const fixed = await checkout.commitAll("Fix");
  assert.equal(await checkout.push("ferns"), true);
  assert.equal(git(origin, "rev-parse", "ferns"), fixed);
  assert.equal(await source.head(), head);
  assert.equal(await source.dirty(), false);

  // A competing push must not be overwritten.
  git(work, "commit", "--allow-empty", "-m", "Competing change");
  git(work, "push", "origin", "HEAD:refs/heads/other");
  assert.equal(await checkout.push("other"), false);
  await cleanup();
  assert.ok(!existsSync(checkout.dir));
});

test("missing or conflicting definitions fail before running any tools", async () => {
  const { work } = repository();
  const checkout = new Checkout(work);
  const container = new DevContainer(work);
  const start = () => container.start(checkout, { log: () => {}, usesToken: () => false });
  await assert.rejects(start, /expected exactly one/);
  writeFileSync(join(work, ".devcontainer.json"), "{}");
  mkdirSync(join(work, ".devcontainer"));
  writeFileSync(join(work, ".devcontainer/devcontainer.json"), "{}");
  await assert.rejects(start, /expected exactly one/);
});

test("missing Docker is an environment error, not a project check failure", async () => {
  const { work } = repository();
  const checkout = new Checkout(work);
  const container = new DevContainer(work);
  writeFileSync(join(work, ".devcontainer.json"), '{"image":"example"}');
  delete process.env.DOCKER_CONTEXT;
  process.env.DOCKER_HOST = `unix://${work}/missing.sock`;
  process.env.COPILOT_GITHUB_TOKEN = "separate";
  await assert.rejects(
    container.start(checkout, { log: () => {}, usesToken: () => false }),
    /dev container setup failed: .*docker/i,
  );
});
