import "./scratch.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DevContainer } from "../src/devcontainer.ts";
import { copilotToken } from "../src/container-copilot.ts";
import { Checkout } from "../src/git.ts";
import { followCheckout, MemoryForge } from "../src/memory.ts";
import { projectWorkspace } from "../src/workspace.ts";
import { git, reply, repository, seedFinding, setup, verdict } from "./harness.ts";

test("an idle rerun skips setup, but a new thread on the same head still gets a container", async () => {
  let starts = 0;
  const { store, run, calls } = setup(
    {
      review: [{ summary: "Looks fine.", findings: [] }],
      fix: [
        () => {
          assert.equal(starts, 2);
          return reply();
        },
      ],
      verify: [verdict("resolved")],
    },
    {
      prepareEnvironment: async () => {
        starts++;
      },
    },
  );
  await run();
  assert.equal(starts, 1);
  assert.match((await run()).skipped ?? "", /nothing new/);
  assert.equal(starts, 1);

  seedFinding(store);
  assert.equal((await run()).resolved, 1);
  assert.equal(starts, 2);
  assert.deepEqual(calls, { review: 1, fix: 1, verify: 1 });
});

test("a CI-only repair starts the environment, but a repeat of the handled failure does not", async () => {
  let starts = 0;
  const { store, run } = setup(
    { fix: [reply] },
    {
      prepareEnvironment: async () => {
        starts++;
      },
    },
  );
  store.pr.labels = ["autofix"];
  store.failedChecks = { [store.pr.headSha]: [{ name: "Tests" }] };
  await run();
  assert.equal(starts, 1);
  assert.match((await run()).skipped ?? "", /nothing new/);
  assert.equal(starts, 1);
});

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

test("a disposable checkout pushes the supplied commit SHA even if HEAD moves before push", async (t) => {
  const { work, origin } = repository();
  const source = new Checkout(work);
  const start = await source.head();
  const base = git(work, "rev-parse", "main");
  const { checkout, cleanup } = await projectWorkspace(source, start, base);
  t.after(cleanup);

  writeFileSync(join(checkout.dir, "valid.txt"), "fix\n");
  const valid = await checkout.commitAll("Validated fix");
  assert.ok(valid);

  // Move HEAD in the disposable checkout to an extra commit, then push the validated SHA.
  writeFileSync(join(checkout.dir, "rogue.txt"), "later\n");
  git(checkout.dir, "add", "rogue.txt");
  git(checkout.dir, "commit", "--quiet", "-m", "Unvalidated move");
  assert.notEqual(await checkout.head(), valid);

  assert.equal(await checkout.push("ferns", { commit: valid, expected: start }), true);
  assert.equal(git(origin, "rev-parse", "ferns"), valid);
  assert.equal(git(origin, "ls-tree", "ferns", "rogue.txt"), "");

  // Non-fast-forward push with matching lease is still refused.
  await assert.rejects(
    checkout.push("ferns", { commit: base, expected: valid }),
    /Refusing a non-fast-forward push/,
  );
  assert.equal(git(origin, "rev-parse", "ferns"), valid);
});

test("a disposable checkout transfers diverged base history for diffs and dry-run updates", async (t) => {
  const { work, store } = setup({});
  const head = store.pr.headSha;

  // Advance main independently so the PR base is no longer an ancestor of the PR head
  git(work, "checkout", "--quiet", "main");
  writeFileSync(join(work, "README.md"), "hi\nfrom main\n");
  git(work, "commit", "--quiet", "-am", "Advance base");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/main");
  const base = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "--quiet", "--detach", head);
  store.pr.baseSha = base;
  store.diff = git(work, "diff", "--no-color", `${base}...${head}`);

  const { checkout, cleanup } = await projectWorkspace(new Checkout(work), head, base);
  t.after(cleanup);
  assert.equal(await checkout.git("remote"), "");

  // Symmetric diff against the diverged base works and excludes the base's own commit
  const initial = await checkout.git("diff", "--no-color", `${base}...HEAD`);
  assert.match(initial, /\+export function grow/);
  assert.doesNotMatch(initial, /from main/);

  // Dry-run diff tracking follows new commits in the disposable checkout instead of falling back
  followCheckout(store, checkout);
  writeFileSync(join(checkout.dir, "a.ts"), "one\ntwo\nthree\nguarded\n");
  await checkout.commitAll("Guard");
  const updated = await new MemoryForge(store, "reviewer").diff();
  assert.match(updated, /\+guarded/);
  assert.doesNotMatch(updated, /from main/);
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

test("missing Docker is an environment error, not a project check failure", async (t) => {
  const originalHost = process.env.DOCKER_HOST;
  const originalContext = process.env.DOCKER_CONTEXT;
  t.after(() => {
    if (originalHost === undefined) {
      delete process.env.DOCKER_HOST;
    } else {
      process.env.DOCKER_HOST = originalHost;
    }
    if (originalContext === undefined) {
      delete process.env.DOCKER_CONTEXT;
    } else {
      process.env.DOCKER_CONTEXT = originalContext;
    }
  });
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

test("cancelling setup coordinates with an in-flight up command to remove late-created containers", async (t) => {
  const { work } = repository();
  const root = join(work, "..");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const upStarted = join(root, "up-started");
  const psCalled = join(root, "ps-called");
  const containerState = join(root, "container-id");
  const dockerLog = join(root, "docker.log");

  // Fake devcontainer CLI: traps SIGTERM during `up`, waits until the first cleanup sweep runs,
  // then creates a container right before exiting.
  writeFileSync(
    join(bin, "devcontainer"),
    `#!/bin/sh
if [ "$1" = "read-configuration" ]; then
  printf '{"configuration":{"image":"fake"}}\n'
  exit 0
fi
if [ "$1" = "up" ]; then
  trap '
    while [ ! -f "${psCalled}" ]; do sleep 0.02; done
    printf "late-container-123\n" > "${containerState}"
    exit 143
  ' TERM
  touch "${upStarted}"
  while true; do sleep 0.05; done
fi
exit 1
`,
    { mode: 0o755 },
  );

  // Fake docker CLI: records ps/rm calls and serves the state file's container ID.
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
case "$1" in
  info)
    printf '29.0.0\n'
    ;;
  ps)
    printf 'ps\n' >> "${dockerLog}"
    touch "${psCalled}"
    if [ -f "${containerState}" ]; then
      cat "${containerState}"
    fi
    ;;
  inspect)
    printf 'sha256:fake\n'
    ;;
  rm)
    printf '%s\n' "$*" >> "${dockerLog}"
    # Removing a container can outlast the two-second metadata probes.
    sleep 3
    rm -f "${containerState}"
    ;;
esac
`,
    { mode: 0o755 },
  );

  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ""}`;
  process.env.COPILOT_GITHUB_TOKEN = "separate";
  t.after(() => {
    process.env.PATH = originalPath;
  });

  writeFileSync(join(work, ".devcontainer.json"), '{"image":"fake"}');
  const checkout = new Checkout(work);
  const container = new DevContainer(work);
  const stop = new AbortController();
  const starting = container.start(checkout, {
    signal: stop.signal,
    log: () => {},
    usesToken: () => false,
  });

  const deadline = Date.now() + 10_000;
  while (!existsSync(upStarted)) {
    assert.ok(Date.now() < deadline, "timed out waiting for fake devcontainer up");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  stop.abort(new Error("cancelled during up"));
  await assert.rejects(starting, /cancelled during up/);
  await container.close();

  const log = readFileSync(dockerLog, "utf8").trim().split("\n");
  assert.ok(log.filter((line) => line === "ps").length >= 2, log.join("\n"));
  assert.ok(
    log.some((line) => line.includes("rm -fv late-container-123")),
    log.join("\n"),
  );
  assert.ok(!existsSync(containerState));
});

test("lockfile lookup matches the Dev Container CLI naming for both config locations", async (t) => {
  const cases = [
    {
      config: ".devcontainer/devcontainer.json",
      lock: ".devcontainer/devcontainer-lock.json",
      flag: "--frozen-lockfile",
    },
    {
      config: ".devcontainer/devcontainer.json",
      lock: ".devcontainer/.devcontainer-lock.json",
      flag: "--no-lockfile",
    },
    {
      config: ".devcontainer/devcontainer.json",
      lock: undefined,
      flag: "--no-lockfile",
    },
    {
      config: ".devcontainer.json",
      lock: ".devcontainer-lock.json",
      flag: "--frozen-lockfile",
    },
    {
      config: ".devcontainer.json",
      lock: "devcontainer-lock.json",
      flag: "--no-lockfile",
    },
    {
      config: ".devcontainer.json",
      lock: undefined,
      flag: "--no-lockfile",
    },
  ];

  const originalPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = originalPath;
  });

  for (const entry of cases) {
    const { work } = repository();
    const root = join(work, "..");
    const bin = join(root, "bin");
    const argsLog = join(root, "up-args.log");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "devcontainer"),
      `#!/bin/sh
if [ "$1" = "read-configuration" ]; then
  printf '{"configuration":{"image":"fake"}}\n'
  exit 0
fi
if [ "$1" = "up" ]; then
  printf '%s\n' "$*" > "${argsLog}"
  exit 1
fi
exit 1
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/sh
if [ "$1" = "info" ]; then
  printf '29.0.0\n'
fi
`,
      { mode: 0o755 },
    );

    if (entry.config.includes("/")) {
      mkdirSync(join(work, ".devcontainer"), { recursive: true });
    }
    writeFileSync(join(work, entry.config), '{"image":"fake"}');
    if (entry.lock) {
      writeFileSync(join(work, entry.lock), '{"features":{}}');
    }

    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    process.env.COPILOT_GITHUB_TOKEN = "separate";
    const container = new DevContainer(work);
    await assert.rejects(
      container.start(new Checkout(work), { log: () => {}, usesToken: () => false }),
      /devcontainer up failed/,
    );
    const args = readFileSync(argsLog, "utf8").trim().split(/\s+/);
    assert.ok(
      args.includes(entry.flag),
      `${entry.config} with ${entry.lock ?? "no lockfile"}: expected ${entry.flag}, got ${args.join(" ")}`,
    );
    assert.ok(
      !args.includes(entry.flag === "--frozen-lockfile" ? "--no-lockfile" : "--frozen-lockfile"),
    );
  }
});
