import "./scratch.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createPrivateKey, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { Checkout, type PushAuth } from "../src/git.ts";
import { forges } from "../src/forges.ts";
import { appJwt, githubAppPushAuth } from "../src/push-app.ts";
import type { Remote } from "../src/remote.ts";
import { git, repository } from "./harness.ts";

const CLI = new URL("../src/autoreview.ts", import.meta.url).pathname;
const FAKE = new URL("./fake-copilot.ts", import.meta.url).pathname;
const GIT_HTTP_BACKEND = join(
  execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(),
  "git-http-backend",
);

const servers: Server[] = [];
after(() => servers.forEach((server) => server.close()));

const { privateKey: RSA_PRIVATE_KEY, publicKey: RSA_PUBLIC_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const { privateKey: EC_PRIVATE_KEY } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const GITHUB_REMOTE: Remote = { url: "https://github.com", owner: "o", repo: "r" };

function verifyJwt(token: string): {
  alg: string;
  typ: string;
  iss: string;
  iat: number;
  exp: number;
} {
  const parts = token.split(".");
  assert.equal(parts.length, 3);
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${parts[0]}.${parts[1]}`);
  assert.equal(verifier.verify(RSA_PUBLIC_KEY, Buffer.from(parts[2], "base64url")), true);
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  return { ...header, ...payload };
}

/** Serve a bare Git repository over smart HTTP via `git-http-backend`, validating Authorization. */
async function startGitHttpServer(options: {
  bareDir: string;
  /** Optional public URL path (e.g. "/o/r.git") mapped to `bareDir`. */
  repoPath?: string;
  acceptAuth: (authorization: string | undefined, request: IncomingMessage) => boolean;
}): Promise<{ origin: string; url: string; authHeaders: (string | undefined)[] }> {
  const { bareDir, repoPath, acceptAuth } = options;
  execFileSync("git", ["--git-dir", bareDir, "config", "http.receivepack", "true"]);
  const authHeaders: (string | undefined)[] = [];
  const bareName = bareDir.split("/").at(-1)!;
  const publicPrefix = repoPath ?? `/${bareName}`;

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const auths: string[] = [];
    for (let i = 0; i < request.rawHeaders.length; i += 2) {
      if (request.rawHeaders[i].toLowerCase() === "authorization") {
        auths.push(request.rawHeaders[i + 1]);
      }
    }
    const auth = auths.length === 1 ? auths[0] : undefined;
    authHeaders.push(auth);
    if (!acceptAuth(auth, request)) {
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' }).end("Unauthorized");
      return;
    }

    const parsed = new URL(request.url ?? "/", "http://127.0.0.1");
    const pathInfo = parsed.pathname.startsWith(publicPrefix)
      ? `/${bareName}${parsed.pathname.slice(publicPrefix.length)}`
      : parsed.pathname;
    const child = spawn(GIT_HTTP_BACKEND, [], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: dirname(bareDir),
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: pathInfo,
        QUERY_STRING: parsed.search.slice(1),
        REQUEST_METHOD: request.method ?? "GET",
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        REMOTE_USER: "x-access-token",
      },
    });
    request.pipe(child.stdin);

    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stdout.on("end", () => {
      const output = Buffer.concat(chunks);
      const separator = output.indexOf("\r\n\r\n");
      const headerText = output.subarray(0, separator).toString("utf8");
      const body = output.subarray(separator + 4);
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of headerText.split("\r\n")) {
        const colon = line.indexOf(":");
        if (colon === -1) {
          continue;
        }
        const key = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (key.toLowerCase() === "status") {
          status = Number.parseInt(value, 10) || 200;
        } else {
          headers[key] = value;
        }
      }
      response.writeHead(status, headers).end(body);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  return { origin, url: `${origin}${publicPrefix}`, authHeaders };
}

test("appJwt creates a verifiable RS256 JWT with bounded lifetime", () => {
  const jwt = appJwt("123456", createPrivateKey(RSA_PRIVATE_KEY), 1_700_000_000);
  const decoded = verifyJwt(jwt);
  assert.equal(decoded.alg, "RS256");
  assert.equal(decoded.typ, "JWT");
  assert.equal(decoded.iss, "123456");
  assert.equal(decoded.iat, 1_699_999_940);
  assert.equal(decoded.exp, 1_700_000_540);
});

test("githubAppPushAuth validates configuration and fails fast", async () => {
  const api = "https://api.github.com";
  assert.equal(githubAppPushAuth(GITHUB_REMOTE, { api, env: {} }), undefined);
  assert.throws(
    () =>
      githubAppPushAuth(GITHUB_REMOTE, {
        api,
        env: { AUTOREVIEW_PUSH_APP_ID: "123" },
      }),
    /both push-app-id and push-app-private-key must be set together/,
  );
  assert.throws(
    () =>
      githubAppPushAuth(GITHUB_REMOTE, {
        api,
        env: { AUTOREVIEW_PUSH_APP_PRIVATE_KEY: RSA_PRIVATE_KEY },
      }),
    /both push-app-id and push-app-private-key must be set together/,
  );
  await assert.rejects(
    forges(
      { url: "https://gitea.example", owner: "o", repo: "r" },
      {
        env: {
          GITEA_ACTIONS: "true",
          GITEA_TOKEN: "gitea-token",
          AUTOREVIEW_PUSH_APP_ID: "123",
          AUTOREVIEW_PUSH_APP_PRIVATE_KEY: RSA_PRIVATE_KEY,
        },
      },
    ),
    /only supported on GitHub/,
  );
  assert.throws(
    () =>
      githubAppPushAuth(GITHUB_REMOTE, {
        api,
        env: {
          AUTOREVIEW_PUSH_APP_ID: "123 456",
          AUTOREVIEW_PUSH_APP_PRIVATE_KEY: RSA_PRIVATE_KEY,
        },
      }),
    /must not contain whitespace/,
  );
  assert.throws(
    () =>
      githubAppPushAuth(GITHUB_REMOTE, {
        api,
        env: {
          AUTOREVIEW_PUSH_APP_ID: "123",
          AUTOREVIEW_PUSH_APP_PRIVATE_KEY: "not-a-pem",
        },
      }),
    /not a valid PEM private key/,
  );
  assert.throws(
    () =>
      githubAppPushAuth(GITHUB_REMOTE, {
        api,
        env: {
          AUTOREVIEW_PUSH_APP_ID: "123",
          AUTOREVIEW_PUSH_APP_PRIVATE_KEY: EC_PRIVATE_KEY,
        },
      }),
    /must be an RSA private key/,
  );
});

test("githubAppPushAuth mints repo-scoped contents:write tokens, caches installation ID, masks and revokes", async () => {
  let lookups = 0;
  let mints = 0;
  const revoked: string[] = [];
  const tokenBodies: unknown[] = [];

  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) {
      text += chunk;
    }
    const auth = request.headers.authorization ?? "";
    if (request.method === "GET" && request.url === "/repos/o/r/installation") {
      lookups++;
      const decoded = verifyJwt(auth.replace(/^Bearer /, ""));
      assert.equal(decoded.iss, "999");
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ id: 77 }));
    } else if (request.method === "POST" && request.url === "/app/installations/77/access_tokens") {
      mints++;
      verifyJwt(auth.replace(/^Bearer /, ""));
      tokenBodies.push(JSON.parse(text));
      response
        .writeHead(201, { "Content-Type": "application/json" })
        .end(JSON.stringify({ token: `ghs_minted_${mints}` }));
    } else if (request.method === "DELETE" && request.url === "/installation/token") {
      revoked.push(auth.replace(/^Bearer /, ""));
      response.writeHead(revoked.length === 1 ? 204 : 500).end();
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const masked: string[] = [];
  const logs: string[] = [];
  const pushAuth = githubAppPushAuth(GITHUB_REMOTE, {
    api,
    env: {
      GITHUB_ACTIONS: "true",
      AUTOREVIEW_PUSH_APP_ID: "999",
      AUTOREVIEW_PUSH_APP_PRIVATE_KEY: RSA_PRIVATE_KEY,
    },
    mask: (token) => masked.push(token),
    log: (message) => logs.push(message),
  });
  assert.ok(pushAuth);

  // Two pushes mint two fresh tokens while reusing the installation ID lookup
  const first = await pushAuth.acquire();
  assert.equal(first.username, "x-access-token");
  assert.equal(first.token, "ghs_minted_1");
  await first.release?.();

  const second = await pushAuth.acquire();
  assert.equal(second.token, "ghs_minted_2");
  await second.release?.();

  assert.equal(lookups, 1);
  assert.equal(mints, 2);
  assert.deepEqual(tokenBodies, [
    { repositories: ["r"], permissions: { contents: "write" } },
    { repositories: ["r"], permissions: { contents: "write" } },
  ]);
  assert.deepEqual(masked, ["ghs_minted_1", "ghs_minted_2"]);
  assert.deepEqual(revoked, ["ghs_minted_1", "ghs_minted_2"]);
  assert.match(logs.join("\n"), /could not revoke GitHub App push token \(HTTP 500\)/);
});

test("githubAppPushAuth surfaces API errors cleanly without leaking private key material", async () => {
  const pushAuth = githubAppPushAuth(GITHUB_REMOTE, {
    api: "https://api.github.com",
    env: {
      AUTOREVIEW_PUSH_APP_ID: "999",
      AUTOREVIEW_PUSH_APP_PRIVATE_KEY: RSA_PRIVATE_KEY,
    },
    fetch: (async () =>
      new Response(JSON.stringify({ message: "Not Found" }), { status: 404 })) as typeof fetch,
  });
  assert.ok(pushAuth);
  await assert.rejects(pushAuth.acquire(), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /installation lookup failed.*HTTP 404.*Not Found/);
    assert.doesNotMatch(error.message, /PRIVATE KEY/);
    return true;
  });
});

test("Checkout.push authenticates over HTTP with pushAuth, overrides stale config, and releases on success or rejection", async () => {
  const { origin, work } = repository();
  const minted = "ghs_ephemeral_push_token";
  const expectedHeader = `basic ${Buffer.from(`x-access-token:${minted}`).toString("base64")}`;
  const { url, authHeaders } = await startGitHttpServer({
    bareDir: origin,
    acceptAuth: (auth) => auth?.toLowerCase() === expectedHeader.toLowerCase(),
  });

  // Configure origin with an old credential and stale host- and repo-scoped extraheaders
  const parsed = new URL(url);
  const oldOriginUrl = `http://old-user:old-secret@${parsed.host}${parsed.pathname}`;
  git(work, "remote", "set-url", "origin", oldOriginUrl);
  git(work, "config", `http.${parsed.origin}/.extraheader`, "AUTHORIZATION: basic T0xE");
  git(work, "config", `http.${url}.extraheader`, "AUTHORIZATION: basic T0xEX1BBVEg=");
  git(work, "config", `http.${url}/.extraheader`, "AUTHORIZATION: basic T0xEX1BBVEhfU0xBU0g=");

  let acquires = 0;
  let releases = 0;
  const pushAuth: PushAuth = {
    async acquire() {
      acquires++;
      return {
        username: "x-access-token",
        token: minted,
        release: async () => {
          releases++;
        },
      };
    },
  };

  // Push a new commit using pushAuth and confirm .git/config is untouched
  const checkout = new Checkout(work, undefined, { pushAuth });
  const start = await checkout.head();
  writeFileSync(join(work, "note.txt"), "pushed via app\n");
  const next = await checkout.commitAll("App-pushed fix");
  assert.ok(next);
  assert.equal(await checkout.push("ferns", { commit: next, expected: start }), true);
  assert.equal(git(origin, "rev-parse", "ferns"), next);
  assert.equal(git(work, "remote", "get-url", "origin"), oldOriginUrl);
  assert.equal(acquires, 1);
  assert.equal(releases, 1);
  assert.ok(authHeaders.length > 0);
  assert.ok(authHeaders.every((header) => header?.toLowerCase() === expectedHeader.toLowerCase()));

  // A branch-moved race still verifies via ls-remote with pushAuth and releases the token
  writeFileSync(join(work, "race.txt"), "racing fix\n");
  const racing = await checkout.commitAll("Racing fix");
  assert.ok(racing);
  const moved = git(origin, "rev-parse", "main");
  git(origin, "update-ref", "refs/heads/ferns", moved);
  assert.equal(await checkout.push("ferns", { commit: racing, expected: next }), false);
  assert.equal(acquires, 2);
  assert.equal(releases, 2);
});

test("Checkout.push prefers pushAuth.remoteUrl over a different origin fetch URL", async () => {
  const { origin, work } = repository();
  const minted = "ghs_authoritative_target_token";
  const expectedHeader = `basic ${Buffer.from(`x-access-token:${minted}`).toString("base64")}`;
  const canonical = await startGitHttpServer({
    bareDir: origin,
    repoPath: "/o/r.git",
    acceptAuth: (auth) => auth?.toLowerCase() === expectedHeader.toLowerCase(),
  });

  // Stand up a separate HTTP mirror server that must receive neither the push nor the token
  const mirrorRequests: string[] = [];
  const mirror = createServer((request, response) => {
    mirrorRequests.push(`${request.method} ${request.url} ${request.headers.authorization ?? ""}`);
    response.writeHead(500).end("mirror should not be contacted");
  });
  await new Promise<void>((resolve) => mirror.listen(0, "127.0.0.1", resolve));
  servers.push(mirror);
  const mirrorUrl = `http://127.0.0.1:${(mirror.address() as AddressInfo).port}/o/r.git`;
  git(work, "remote", "set-url", "origin", mirrorUrl);

  const pushAuth: PushAuth = {
    remoteUrl: canonical.url,
    async acquire() {
      return { username: "x-access-token", token: minted };
    },
  };
  const checkout = new Checkout(work, undefined, { pushAuth });
  const start = await checkout.head();
  writeFileSync(join(work, "canonical.txt"), "sent to canonical target\n");
  const next = await checkout.commitAll("Canonical target push");
  assert.ok(next);

  assert.equal(await checkout.push("ferns", { commit: next, expected: start }), true);
  assert.equal(git(origin, "rev-parse", "ferns"), next);
  assert.equal(git(work, "remote", "get-url", "origin"), mirrorUrl);
  assert.deepEqual(mirrorRequests, []);
  assert.ok(canonical.authHeaders.length > 0);
  assert.ok(
    canonical.authHeaders.every((header) => header?.toLowerCase() === expectedHeader.toLowerCase()),
  );
});

test("CLI pushes via GitHub App, keeps API writes on GITHUB_TOKEN, strips key from checks, and skips dispatch", async () => {
  const { origin, work } = repository();
  const minted = "ghs_cli_app_token";
  const expectedGitAuth = `basic ${Buffer.from(`x-access-token:${minted}`).toString("base64")}`;
  const gitServer = await startGitHttpServer({
    bareDir: origin,
    repoPath: "/o/r.git",
    acceptAuth: (auth, request) => {
      // Allow GITHUB_TOKEN for reads (fetch) and require the App token for receive-pack (push)
      const isPush = request.url?.includes("git-receive-pack") || request.method === "POST";
      if (!isPush) {
        return true;
      }
      return auth?.toLowerCase() === expectedGitAuth.toLowerCase();
    },
  });

  // Configure .autoreview.json with dispatch and a check that verifies the App key was stripped
  writeFileSync(
    join(work, ".autoreview.json"),
    JSON.stringify({
      dispatch: ["release.yml"],
      checks: ['test -z "$AUTOREVIEW_PUSH_APP_PRIVATE_KEY" && test -z "$AUTOREVIEW_PUSH_APP_ID"'],
    }),
  );
  git(work, "add", "-A");
  git(work, "commit", "--quiet", "-m", "Configure autoreview");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/ferns");
  const head = git(work, "rev-parse", "HEAD");
  const baseSha = git(work, "rev-parse", "main");
  execFileSync("git", ["--git-dir", origin, "update-ref", "refs/pull/7/head", head]);

  // Point origin at the HTTP git server with GITHUB_TOKEN credentials
  const parsedGit = new URL(gitServer.url);
  git(
    work,
    "remote",
    "set-url",
    "origin",
    `http://x-access-token:workflow-token@${parsedGit.host}${parsedGit.pathname}`,
  );

  // Stub GitHub REST + GraphQL API recording all writes and token mint/revocation
  const dispatches: string[] = [];
  const apiTokens: string[] = [];
  let revoked = false;
  const threadComments = [
    {
      fullDatabaseId: "10",
      body: "Doubling overflows.",
      author: { login: "kurt" },
      createdAt: "2026-01-01T00:00:00Z",
    },
  ];
  const apiServer = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) {
      text += chunk;
    }
    const auth = request.headers.authorization ?? "";
    const path = new URL(request.url ?? "/", "http://stub").pathname;
    if (request.method === "GET" && path === "/repos/o/r/installation") {
      verifyJwt(auth.replace(/^Bearer /, ""));
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ id: 55 }));
    } else if (request.method === "POST" && path === "/app/installations/55/access_tokens") {
      verifyJwt(auth.replace(/^Bearer /, ""));
      response
        .writeHead(201, { "Content-Type": "application/json" })
        .end(JSON.stringify({ token: minted }));
    } else if (request.method === "DELETE" && path === "/installation/token") {
      assert.equal(auth, `Bearer ${minted}`);
      revoked = true;
      response.writeHead(204).end();
    } else if (path === "/graphql") {
      apiTokens.push(auth);
      response.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "T1",
                      isResolved: false,
                      path: "a.ts",
                      line: 2,
                      originalLine: 2,
                      diffSide: "RIGHT",
                      comments: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: threadComments,
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      );
    } else if (request.method === "POST" && path.endsWith("/replies")) {
      apiTokens.push(auth);
      const body = JSON.parse(text) as { body: string };
      threadComments.push({
        fullDatabaseId: String(10 + threadComments.length),
        body: body.body,
        author: { login: "github-actions[bot]" },
        createdAt: "2026-01-01T00:00:01Z",
      });
      response
        .writeHead(201, { "Content-Type": "application/json" })
        .end(JSON.stringify({ id: 99 }));
    } else if (request.method === "GET" && path === "/repos/o/r/pulls/7") {
      apiTokens.push(auth);
      const accept = request.headers.accept ?? "";
      if (accept.includes("application/vnd.github.diff")) {
        response.writeHead(200).end(git(origin, "diff", `${baseSha}..refs/heads/ferns`));
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          number: 7,
          title: "Fix",
          body: "",
          user: { login: "kurt" },
          draft: false,
          state: "open",
          labels: [{ name: "autofix" }],
          head: {
            ref: "ferns",
            sha: git(origin, "rev-parse", "ferns"),
            repo: { full_name: "o/r" },
          },
          base: { ref: "main", sha: baseSha, repo: { full_name: "o/r" } },
          mergeable: true,
          mergeable_state: "clean",
          changed_files: 1,
        }),
      );
    } else if (request.method === "GET" && path === "/repos/o/r/pulls") {
      apiTokens.push(auth);
      response.writeHead(200, { "Content-Type": "application/json" }).end("[]");
    } else if (request.method === "GET" && path === "/repos/o/r/branches/main") {
      apiTokens.push(auth);
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ commit: { sha: baseSha } }));
    } else if (request.method === "GET" && path.includes("/check-runs")) {
      apiTokens.push(auth);
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ check_runs: [] }));
    } else if (request.method === "GET") {
      apiTokens.push(auth);
      response.writeHead(200, { "Content-Type": "application/json" }).end("[]");
    } else if (request.method === "POST" && path.includes("/dispatches")) {
      dispatches.push(path);
      response.writeHead(204).end();
    } else {
      apiTokens.push(auth);
      response
        .writeHead(201, { "Content-Type": "application/json" })
        .end(JSON.stringify({ id: 99 }));
    }
  });
  await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  servers.push(apiServer);
  const api = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

  // Script fake copilot to apply a fix to a.ts
  const stepsDir = mkdtempSync(join(tmpdir(), "autoreview-push-app-cli-"));
  mkdirSync(stepsDir, { recursive: true });
  const stepsFile = join(stepsDir, "steps.json");
  writeFileSync(
    stepsFile,
    JSON.stringify([
      {
        write: { "a.ts": "export function double(n: number) {\n  return n * 3;\n}\n" },
        stdout: JSON.stringify({
          action: "fix",
          body: "Updated multiplier.",
          commit: "Update multiplier",
        }),
      },
    ]),
  );

  // Run the CLI end-to-end
  let stderr = "";
  let stdout = "";
  const child = spawn("node", [CLI, "run", "--pr", "7", "--checkout", work], {
    env: {
      ...process.env,
      GITHUB_ACTIONS: "true",
      GITEA_ACTIONS: "",
      GITHUB_SERVER_URL: gitServer.origin,
      GITHUB_REPOSITORY: "o/r",
      GITHUB_API_URL: api,
      GITHUB_GRAPHQL_URL: `${api}/graphql`,
      GITHUB_TOKEN: "workflow-token",
      COPILOT_GITHUB_TOKEN: "copilot-token",
      AUTOREVIEW_PUSH_APP_ID: "4242",
      AUTOREVIEW_PUSH_APP_PRIVATE_KEY: RSA_PRIVATE_KEY,
      AUTOREVIEW_COPILOT: FAKE,
      FAKE_COPILOT: stepsFile,
    },
  });
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve) => child.once("close", resolve));

  assert.equal(code, 0, stderr);
  assert.notEqual(git(origin, "rev-parse", "ferns"), head, "fixer commit should be pushed");
  assert.equal(revoked, true, "ephemeral push token should be revoked");
  assert.deepEqual(dispatches, [], "workflow_dispatch should be skipped when push-app is active");
  assert.match(
    stderr,
    /skipped dispatch, since push-app pushes trigger pull_request workflows directly/,
  );
  assert.match(stdout, new RegExp(`::add-mask::${minted}`));
  assert.ok(apiTokens.length > 0);
  assert.ok(apiTokens.every((token) => token === "Bearer workflow-token"));
});
