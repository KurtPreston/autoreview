#!/usr/bin/env -S node --use-system-ca
// Print the pull request a failed Gitea workflow run tested, or nothing. Gitea's workflow_run
// event names no pull request: a run a pull request started has the pull's ref in its path,
// and a push's run is matched to the open pull request whose head it tested. Reads
// GITHUB_EVENT_PATH, GITHUB_SERVER_URL, GITHUB_REPOSITORY and GITEA_TOKEN.
import { readFileSync } from "node:fs";
import { Gitea } from "./gitea.ts";

interface WorkflowRunEvent {
  workflow_run?: { path?: string; head_sha?: string };
}

const env = process.env;
const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8")) as WorkflowRunEvent;
const run = event.workflow_run ?? {};

// A pull request's run has a path such as `ci.yml@refs/pull/7/head`
const pull = /@refs\/pull\/(\d+)\/head$/.exec(run.path ?? "");
let number = pull ? Number(pull[1]) : undefined;
if (!number && run.head_sha) {
  const [owner = "", repo = ""] = (env.GITHUB_REPOSITORY ?? "").split("/");
  const url = (env.GITHUB_SERVER_URL ?? "").replace(/\/$/, "");
  const gitea = new Gitea({ url, owner, repo, token: env.GITEA_TOKEN ?? "" });
  number = await gitea.openPullRequestAt(run.head_sha);
}
if (number) {
  console.log(number);
}
