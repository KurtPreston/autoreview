import assert from "node:assert/strict";
import { test } from "node:test";
import type { Forge } from "../src/forge.ts";
import { dispatchAfterPush } from "../src/trigger.ts";

/** A forge that only records dispatches and reports one head, failing for one workflow. */
function recorder(headSha: string | Error = "aaaaaaa1111111"): { forge: Forge; started: string[] } {
  const started: string[] = [];
  const pullRequest = async () => {
    if (headSha instanceof Error) {
      throw headSha;
    }
    return { headSha };
  };
  const dispatch = async (workflow: string, ref: string) => {
    if (workflow === "broken.yml") {
      throw new Error("404 not found");
    }
    started.push(`${workflow}@${ref}`);
  };
  return { forge: { pullRequest, dispatch } as unknown as Forge, started };
}

test("each configured workflow starts on the head branch, past failures", async () => {
  const { forge, started } = recorder("aaaaaaa1111111");
  const logs: string[] = [];
  await dispatchAfterPush({
    forge,
    pr: 7,
    head: "aaaaaaa1111111",
    workflows: ["broken.yml", "checks.yml"],
    branch: "ferns",
    log: (message) => logs.push(message),
  });
  assert.deepEqual(started, ["checks.yml@ferns"]);
  assert.match(logs[0], /couldn't start broken.yml: 404 not found/);
});

test("dispatch is skipped when the pull request head moved or can't be read", async () => {
  const moved = recorder("bbbbbbb2222222");
  const movedLogs: string[] = [];
  await dispatchAfterPush({
    forge: moved.forge,
    pr: 7,
    head: "aaaaaaa1111111",
    workflows: ["checks.yml"],
    branch: "ferns",
    log: (message) => movedLogs.push(message),
  });
  assert.deepEqual(moved.started, []);
  assert.match(movedLogs.join("\n"), /skipped dispatch: ferns moved from aaaaaaa to bbbbbbb/);

  const unreadable = recorder(new Error("502 bad gateway"));
  const errorLogs: string[] = [];
  await dispatchAfterPush({
    forge: unreadable.forge,
    pr: 7,
    head: "aaaaaaa1111111",
    workflows: ["checks.yml"],
    branch: "ferns",
    log: (message) => errorLogs.push(message),
  });
  assert.deepEqual(unreadable.started, []);
  assert.match(errorLogs.join("\n"), /couldn't read pull request head.*502 bad gateway/);
});

test("nothing starts without workflows, a branch, or forge support", async () => {
  const { forge, started } = recorder();
  const logs: string[] = [];
  const log = (message: string) => logs.push(message);
  await dispatchAfterPush({
    forge,
    pr: 7,
    head: "aaaaaaa1111111",
    workflows: [],
    branch: "ferns",
    log,
  });
  await dispatchAfterPush({
    forge,
    pr: 7,
    head: "aaaaaaa1111111",
    workflows: ["checks.yml"],
    branch: undefined,
    log,
  });
  assert.deepEqual(started, []);
  await dispatchAfterPush({
    forge: {} as Forge,
    pr: 7,
    head: "aaaaaaa1111111",
    workflows: ["checks.yml"],
    branch: "b",
    log,
  });
  assert.match(logs.join("\n"), /can't start workflows/);
});
