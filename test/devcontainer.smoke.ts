// Exercise the real Dev Container CLI against a scratch repository, never a live forge.
import "./scratch.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Checkout } from "../src/git.ts";
import { projectWorkspace } from "../src/workspace.ts";
import { git, repository } from "./harness.ts";

const image = "node:22-bookworm";

async function fixture(t: TestContext, config: object) {
  const { work } = repository();
  const folder = join(work, ".devcontainer");
  mkdirSync(folder);
  writeFileSync(join(folder, "devcontainer.json"), JSON.stringify(config));
  writeFileSync(join(folder, "Dockerfile"), `FROM ${image}\n`);
  git(work, "add", ".");
  git(work, "commit", "-m", "Add dev container");
  const { checkout, container, cleanup } = await projectWorkspace(
    new Checkout(work),
    git(work, "rev-parse", "HEAD"),
  );
  t.after(async () => {
    await container.close();
    await cleanup();
    const ids = execFileSync("docker", ["ps", "-aq", "--filter", `label=${container.label}`]);
    assert.equal(ids.length, 0);
  });
  return { container, checkout };
}

for (const config of [{ image }, { build: { dockerfile: "Dockerfile" } }]) {
  test(`starts a clean ${config.image ? "image" : "Dockerfile"} workspace`, async (t) => {
    const { checkout, container } = await fixture(t, {
      ...config,
      postCreateCommand: "touch /tmp/ready",
    });
    await container.start(checkout, { log: t.diagnostic.bind(t) });
    execFileSync("devcontainer", container.execArgs(["test", "-f", "/tmp/ready"]));
  });
}

test("rejects Compose before startup", async (t) => {
  const { checkout, container } = await fixture(t, {
    dockerComposeFile: "compose.yml",
    service: "app",
    workspaceFolder: "/app",
  });
  await assert.rejects(container.start(checkout, { log: console.log }), /Compose/);
});

test("removes a container even when setup fails before returning its ID", async (t) => {
  const { checkout, container } = await fixture(t, { image, postCreateCommand: "exit 17" });
  await assert.rejects(container.start(checkout, { log: console.log }), /postCreateCommand/);
});

test("cancelling a lifecycle command cleans up the running container", async (t) => {
  const { checkout, container } = await fixture(t, {
    image,
    postCreateCommand: "touch started && sleep 60",
  });
  const stop = new AbortController();
  const timer = setInterval(() => {
    if (existsSync(join(checkout.dir, "started"))) {
      stop.abort(new Error("cancelled during setup"));
    }
  }, 100);
  t.after(() => clearInterval(timer));
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)]);
  await assert.rejects(
    container.start(checkout, { log: console.log, signal }),
    /cancelled during setup/,
  );
});

test("setup cannot leave files for the fixer to commit", async (t) => {
  const { checkout, container } = await fixture(t, {
    image,
    postCreateCommand: "touch unexpected",
  });
  await assert.rejects(container.start(checkout, { log: console.log }), /clean checkout/);
});
