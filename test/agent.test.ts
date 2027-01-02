import "./scratch.ts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AgentTimeoutError,
  elapsed,
  fixerPermissions,
  reviewerPermissions,
  runAgent,
  type AgentCall,
  agentEnv,
} from "../src/agent.ts";
import { copilotAgents } from "../src/agents.ts";
import { DEFAULTS } from "../src/config.ts";
import { Checkout } from "../src/git.ts";
import { HostExecution, listProcesses, parseProcStat, parsePsOutput } from "../src/processes.ts";
import { validateAnswer, type Answer } from "../src/schemas.ts";
import { running } from "./harness.ts";

const FAKE = new URL("./fake-copilot.ts", import.meta.url).pathname;

/** Point the runner at the fake CLI, playing back these steps. */
async function fake(
  steps: object[],
): Promise<{ log: () => Promise<{ args: string[]; cwd: string; task: string }[]> }> {
  const dir = await mkdtemp(join(tmpdir(), "autoreview-fake-"));
  const script = join(dir, "steps.json");
  await writeFile(script, JSON.stringify(steps));
  process.env.AUTOREVIEW_COPILOT = FAKE;
  process.env.FAKE_COPILOT = script;
  return {
    log: async () =>
      (await readFile(`${script}.log`, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
  };
}

function call(overrides: Partial<AgentCall<Answer>> = {}): AgentCall<Answer> {
  return {
    name: "fixer",
    role: DEFAULTS.fixer,
    cwd: tmpdir(),
    task: "Do the thing.",
    validate: validateAnswer,
    permissions: fixerPermissions(),
    timeoutMs: 10_000,
    ...overrides,
  };
}

const answer = { action: "reply", body: "It's fine as is." };

test("a valid answer comes back typed, and the call is counted", async () => {
  const { log } = await fake([
    { stdout: `Done.\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`\n` },
  ]);
  const usage = {};
  assert.deepEqual(await runAgent(call(), usage), answer);
  assert.deepEqual(usage, { "gemini-4-neon": 1 });

  // The prompt points at a task file holding the instructions
  const [{ args, task }] = await log();
  assert.match(args[1], /Your task is in \S+task-1\.md\./);
  assert.equal(task, "Do the thing.");
  assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 4), [
    "--model",
    "gemini-4-neon",
    "--reasoning-effort",
    "high",
  ]);
});

test("an invalid answer is retried once in the same session with only the problem", async () => {
  const { log } = await fake([
    { stdout: '{"action":"maybe"}' },
    { stdout: JSON.stringify(answer) },
  ]);
  assert.deepEqual(await runAgent(call(), {}), answer);
  const calls = await log();
  assert.match(calls[1].task, /\$\.action must be one of fix, reply, defer/);
  assert.doesNotMatch(calls[1].task, /Do the thing\./);
  const id = (args: string[]) => args[args.indexOf("--session-id") + 1];
  assert.match(id(calls[0].args), /^[0-9a-f-]{36}$/);
  assert.equal(id(calls[1].args), id(calls[0].args));
});

test("copilotAgents reuses one session per role across calls", async () => {
  const { log } = await fake([
    { stdout: JSON.stringify({ summary: "ok", findings: [] }) },
    {
      stdout: JSON.stringify({
        threads: [{ key: "a.ts:+1", verdict: "resolved", body: "ok" }],
        findings: [],
      }),
    },
    { stdout: JSON.stringify(answer) },
    { stdout: JSON.stringify(answer) },
  ]);
  const agents = copilotAgents({
    config: DEFAULTS,
    checkout: new Checkout(tmpdir()),
    usage: {},
  });
  await agents.review("review");
  await agents.verify("verify", ["a.ts:+1"]);
  await agents.fix("fix a");
  await agents.fix("fix b");

  const calls = await log();
  assert.deepEqual(
    calls.map(({ args }) => args[args.indexOf("--model") + 1]),
    ["gpt-6.3-astra", "gpt-6.3-astra", "gemini-4-neon", "gemini-4-neon"],
  );
  const ids = calls.map(({ args }) => args[args.indexOf("--session-id") + 1]);
  assert.equal(ids[0], ids[1], "review and verify share the reviewer session");
  assert.equal(ids[2], ids[3], "fixer calls share the fixer session");
  assert.notEqual(ids[0], ids[2], "reviewer and fixer have distinct sessions");
});

test("each call logs when it starts, retries, and how it ended", async () => {
  // A retried call logs both attempts and the reason
  await fake([{ stdout: '{"action":"maybe"}' }, { stdout: JSON.stringify(answer) }]);
  const lines: string[] = [];
  await runAgent(call({ log: (line) => lines.push(line) }), {});
  assert.equal(lines.length, 5);
  assert.equal(lines[0], "fixer (gemini-4-neon, high) started");
  assert.match(lines[1], /^fixer \(gemini-4-neon, high\) answered in \d+s$/);
  assert.match(lines[2], /^fixer: invalid answer \(.*\); retrying$/);
  assert.equal(lines[3], "fixer (gemini-4-neon, high) started, retry");

  // A failed run says so
  await fake([{ stdout: "Authentication failed", exit: 1 }]);
  lines.length = 0;
  await assert.rejects(runAgent(call({ log: (line) => lines.push(line) }), {}));
  assert.match(lines[1], /^fixer \(gemini-4-neon, high\) failed after \d+s$/);
});

test("elapsed time reads as seconds, then minutes and seconds", () => {
  assert.equal(elapsed(0, 42_000), "42s");
  assert.equal(elapsed(0, 65_000), "1m 05s");
});

test("two invalid answers or a failed run throw", async () => {
  await fake([{ stdout: "no json here" }]);
  await assert.rejects(
    runAgent(call(), {}),
    /invalid answer \(the answer contains no JSON object\)/,
  );
  await fake([{ stdout: "Authentication failed", exit: 1 }]);
  await assert.rejects(runAgent(call(), {}), /exited 1: Authentication failed/);
});

test("a fixer timeout is distinct from other failures and starts a fresh session", async () => {
  const { log } = await fake([{ sleepMs: 10_000 }, { stdout: JSON.stringify(answer) }]);
  const agents = copilotAgents({
    config: { ...DEFAULTS, agentTimeoutMinutes: 1 / 60 },
    checkout: new Checkout(tmpdir()),
    usage: {},
  });
  await assert.rejects(agents.fix("slow fix"), AgentTimeoutError);
  assert.deepEqual(await agents.fix("next thread"), answer);
  const ids = (await log()).map(({ args }) => args[args.indexOf("--session-id") + 1]);
  assert.notEqual(ids[0], ids[1]);
});

test("host recovery stops detached children that inherit stdio, double-fork, or clear their env", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "autoreview-host-recover-"));
  const pidFiles: string[] = [];
  t.after(async () => {
    for (const file of pidFiles) {
      if (!existsSync(file)) {
        continue;
      }
      const pid = Number((await readFile(file, "utf8")).trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already stopped
        }
      }
    }
  });

  const cases = [
    { name: "inherit-stdio", options: { inheritStdio: true }, delayMs: 10_000 },
    { name: "double-fork", options: { doubleFork: true }, delayMs: 1500 },
    { name: "clear-env", options: { clearEnv: true }, delayMs: 1500 },
    {
      name: "double-fork-clear-env",
      options: { doubleFork: true, clearEnv: true, inheritStdio: true },
      delayMs: 1500,
    },
  ] as const;

  for (const variant of cases) {
    const pidFile = join(dir, `${variant.name}.pid`);
    const leaked = join(dir, `${variant.name}.txt`);
    pidFiles.push(pidFile);
    await fake([
      {
        sleepMs: 60_000,
        detachedWrite: {
          delayMs: variant.delayMs,
          files: { [leaked]: "leaked\n" },
          pidFile,
          ...variant.options,
        },
      },
    ]);
    const execution = new HostExecution();
    const checkout = new Checkout(dir, execution);
    const agents = copilotAgents({
      config: { ...DEFAULTS, agentTimeoutMinutes: 1 / 60 },
      checkout,
      usage: {},
    });
    const started = Date.now();
    await assert.rejects(agents.fix(`slow ${variant.name}`), AgentTimeoutError);
    assert.ok(Date.now() - started < 5000, `${variant.name} hung waiting for detached stdio`);
    const contained = await execution.recoverAfterTimeout();

    assert.equal(existsSync(pidFile), true, `${variant.name} child never started`);
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    if (execution.contained) {
      assert.equal(contained, true);
      assert.equal(running(pid), false);
      assert.equal(existsSync(leaked), false);
    } else {
      assert.equal(contained, false);
      if (variant.name !== "double-fork-clear-env") {
        assert.equal(running(pid), false);
        assert.equal(existsSync(leaked), false);
      }
    }
  }
});

test("uncontained host recovery reports false and still cleans up best-effort without hanging", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "autoreview-host-uncontained-"));
  const pidFiles: string[] = [];
  t.after(async () => {
    for (const file of pidFiles) {
      if (!existsSync(file)) {
        continue;
      }
      const pid = Number((await readFile(file, "utf8")).trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already stopped
        }
      }
    }
  });

  const cases = [
    { name: "double-fork", options: { doubleFork: true }, mustStop: true },
    { name: "clear-env", options: { clearEnv: true }, mustStop: true },
    {
      name: "double-fork-clear-env",
      options: { doubleFork: true, clearEnv: true, inheritStdio: true },
      mustStop: false,
    },
  ] as const;

  for (const variant of cases) {
    const pidFile = join(dir, `${variant.name}.pid`);
    const leaked = join(dir, `${variant.name}.txt`);
    pidFiles.push(pidFile);
    await fake([
      {
        sleepMs: 60_000,
        detachedWrite: {
          delayMs: 10_000,
          files: { [leaked]: "leaked\n" },
          pidFile,
          ...variant.options,
        },
      },
    ]);
    const execution = new HostExecution({ containment: "none" });
    assert.equal(execution.contained, false);
    const checkout = new Checkout(dir, execution);
    const agents = copilotAgents({
      config: { ...DEFAULTS, agentTimeoutMinutes: 1 / 60 },
      checkout,
      usage: {},
    });
    const started = Date.now();
    await assert.rejects(agents.fix(`slow ${variant.name}`), AgentTimeoutError);
    assert.ok(Date.now() - started < 5000, `${variant.name} hung waiting for detached stdio`);
    assert.equal(await execution.recoverAfterTimeout(), false);

    assert.equal(existsSync(pidFile), true, `${variant.name} child never started`);
    if (variant.mustStop) {
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      assert.equal(running(pid), false);
    }
  }
});

test("a transient failure snapshotting descendants still stops the CLI and fails recovery", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "autoreview-host-capture-fail-"));
  const pidFile = join(dir, "clear-env.pid");
  t.after(async () => {
    if (!existsSync(pidFile)) {
      return;
    }
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already stopped
      }
    }
  });

  await fake([
    {
      sleepMs: 60_000,
      detachedWrite: {
        delayMs: 10_000,
        files: { [join(dir, "leaked.txt")]: "leaked\n" },
        pidFile,
        clearEnv: true,
      },
    },
  ]);

  const failure = new Error("transient process scan failure");
  let scans = 0;
  const execution = new HostExecution({
    containment: "none",
    listProcesses: async (envKey) => {
      if (++scans === 1) {
        throw failure;
      }
      return listProcesses(envKey);
    },
  });
  const checkout = new Checkout(dir, execution);
  const agents = copilotAgents({
    config: { ...DEFAULTS, agentTimeoutMinutes: 1 / 60 },
    checkout,
    usage: {},
  });

  const started = Date.now();
  const isSnapshotFailure = (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /transient process scan failure/);
    assert.equal(error.cause, failure);
    return true;
  };
  await assert.rejects(agents.fix("slow clear-env"), isSnapshotFailure);
  assert.ok(Date.now() - started < 5000, "the CLI was not stopped after snapshot failure");
  await assert.rejects(execution.recoverAfterTimeout(), isSnapshotFailure);
  assert.ok(scans >= 2, "subsequent recovery scan should still run");
});

test("stop failures reject promptly without waiting for inherited stdio pipes to close", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "autoreview-host-stop-fail-"));
  const pidFiles: string[] = [];
  t.after(async () => {
    for (const file of pidFiles) {
      if (!existsSync(file)) {
        continue;
      }
      const pid = Number((await readFile(file, "utf8")).trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already stopped
        }
      }
    }
  });

  // Uncontained path: detached child keeps stdout/stderr open for 60s while recovery misses its deadline
  const uncontainedPid = join(dir, "uncontained.pid");
  pidFiles.push(uncontainedPid);
  await fake([
    {
      sleepMs: 60_000,
      detachedWrite: {
        delayMs: 60_000,
        files: { [join(dir, "uncontained.txt")]: "leaked\n" },
        pidFile: uncontainedPid,
        inheritStdio: true,
      },
    },
  ]);
  const uncontained = new HostExecution({
    containment: "none",
    recoverTimeoutMs: 200,
    listProcesses: async () => [
      { pid: 99_999_999, ppid: 1, pgid: 99_999_999, start: "1", zombie: false, tagged: true },
    ],
  });
  const uncontainedAgents = copilotAgents({
    config: { ...DEFAULTS, agentTimeoutMinutes: 1 / 60 },
    checkout: new Checkout(dir, uncontained),
    usage: {},
  });
  let started = Date.now();
  await assert.rejects(
    uncontainedAgents.fix("unbounded uncontained"),
    /timed-out host processes did not stop: 99999999/,
  );
  assert.ok(Date.now() - started < 5000, "runner waited indefinitely for inherited pipes");
  assert.equal(existsSync(uncontainedPid), true, "detached child never started");
  assert.equal(running(Number((await readFile(uncontainedPid, "utf8")).trim())), true);

  // Contained path: systemd scope cleanup fails while a detached child still holds stdio open
  if (new HostExecution().contained) {
    const containedPid = join(dir, "contained.pid");
    pidFiles.push(containedPid);
    await fake([
      {
        sleepMs: 60_000,
        detachedWrite: {
          delayMs: 60_000,
          files: { [join(dir, "contained.txt")]: "leaked\n" },
          pidFile: containedPid,
          inheritStdio: true,
        },
      },
    ]);
    const contained = new HostExecution({
      stopUnit: async () => {
        throw new Error("systemctl kill failed");
      },
    });
    const containedAgents = copilotAgents({
      config: { ...DEFAULTS, agentTimeoutMinutes: 1 / 60 },
      checkout: new Checkout(dir, contained),
      usage: {},
    });
    started = Date.now();
    await assert.rejects(containedAgents.fix("unbounded contained"), /systemctl kill failed/);
    assert.ok(Date.now() - started < 5000, "contained runner waited indefinitely for pipes");
    assert.equal(existsSync(containedPid), true, "detached child never started");
    assert.equal(running(Number((await readFile(containedPid, "utf8")).trim())), true);
  }
});

test("host execution preserves shell-local variables and literal dollar signs in check and agent args", async () => {
  const dir = await mkdtemp(join(tmpdir(), "autoreview-host-args-"));
  const execution = new HostExecution();
  const checkout = new Checkout(dir, execution);
  const checkCommand =
    'value=ok; test "${value}" = ok && printf "%s|%s|%s" "${value}" \'$HOME\' \'${value}\'';
  const result = await checkout.check(checkCommand);
  assert.equal(result.ok, true, result.output);
  assert.equal(result.output, "ok|$HOME|${value}");

  const denied = 'value=ok; test "${value}" = ok && echo $HOME ${HOME} $$';
  const { log } = await fake([{ stdout: JSON.stringify(answer) }]);
  assert.deepEqual(
    await runAgent(call({ cwd: dir, execution, permissions: fixerPermissions([denied]) }), {}),
    answer,
  );
  const [{ args }] = await log();
  assert.ok(args.includes(`shell(${denied})`), `agent args were expanded: ${JSON.stringify(args)}`);
});

test("process parsers handle unusual names, zombies, and macOS ps environment markers", () => {
  const fields = Array.from({ length: 19 }, (_, index) => String(index + 10));
  fields[0] = "1"; // ppid
  fields[1] = "42"; // pgid
  fields[18] = "98765"; // starttime
  assert.deepEqual(parseProcStat(42, `42 (node (worker)) S ${fields.join(" ")}`), {
    pid: 42,
    ppid: 1,
    pgid: 42,
    start: "98765",
    zombie: false,
  });
  assert.equal(parseProcStat(43, `43 (defunct) Z ${fields.join(" ")}`)?.zombie, true);

  const marker = "AUTOREVIEW_EXECUTION_deadbeef=1";
  const ps = [
    `  101     1   101 S    Sun Dec  6 07:25:24 2026 /usr/bin/node worker.js PATH=/bin ${marker} HOME=/tmp`,
    `  102   101   102 Z    Sun Dec  6 07:25:24 2026 <defunct> ${marker}`,
    "  103     1   103 S    Sun Dec 20 07:25:24 2026 /usr/bin/node other.js PATH=/bin",
  ].join("\n");
  assert.deepEqual(parsePsOutput(ps, marker), [
    {
      pid: 101,
      ppid: 1,
      pgid: 101,
      start: "Sun Dec  6 07:25:24 2026",
      zombie: false,
      tagged: true,
    },
    {
      pid: 102,
      ppid: 101,
      pgid: 102,
      start: "Sun Dec  6 07:25:24 2026",
      zombie: true,
      tagged: false,
    },
    {
      pid: 103,
      ppid: 1,
      pgid: 103,
      start: "Sun Dec 20 07:25:24 2026",
      zombie: false,
      tagged: false,
    },
  ]);
});

test("cancelling a call stops the CLI and throws the reason", async () => {
  await fake([{ stdout: JSON.stringify(answer), sleepMs: 10_000 }]);
  const stop = new AbortController();
  const started = Date.now();
  setTimeout(() => stop.abort(new Error("cancelled by SIGTERM")), 200);
  await assert.rejects(runAgent(call({ signal: stop.signal }), {}), /cancelled by SIGTERM/);
  assert.ok(Date.now() - started < 5000, "the CLI kept running after the cancellation");

  // A call cancelled before it starts doesn't run the CLI
  const { log } = await fake([{ stdout: JSON.stringify(answer) }]);
  await assert.rejects(runAgent(call({ signal: stop.signal }), {}), /cancelled by SIGTERM/);
  await assert.rejects(log(), /ENOENT/);
});

test("the reviewer can't write; the fixer can't push or run what the loop denies", async () => {
  assert.deepEqual(reviewerPermissions().deny, ["write"]);
  assert.equal(reviewerPermissions().allowAll, false);

  // The loop denies heavy checks unless the runner can afford them
  assert.ok(fixerPermissions().deny.includes("shell(git push)"));
  assert.ok(fixerPermissions(["npm test"]).deny.includes("shell(npm test)"));
  assert.ok(!fixerPermissions().deny.includes("shell(npm test)"));
});

test("agents run without the tokens the loop posts with, but Copilot keeps its own", () => {
  // In a workflow: the Copilot token is kept, and the forge tokens dropped
  const env = agentEnv({
    PATH: "/bin",
    COPILOT_GITHUB_TOKEN: "copilot",
    GITHUB_TOKEN: "workflow",
    GITEA_TOKEN: "gitea",
    AUTOREVIEW_FIXER_TOKEN: "bot",
    AUTOREVIEW_PUSH_APP_ID: "12345",
    AUTOREVIEW_PUSH_APP_PRIVATE_KEY: "pem",
  });
  assert.deepEqual(env, { PATH: "/bin", COPILOT_GITHUB_TOKEN: "copilot" });

  // Locally, a GitHub token the CLI would have signed in with is handed over
  assert.deepEqual(agentEnv({ GH_TOKEN: "mine" }), { COPILOT_GITHUB_TOKEN: "mine" });
  assert.deepEqual(agentEnv({ HOME: "/h" }), { HOME: "/h" });
});
