/** On-demand GitHub App installation tokens used exclusively for pushing fixer commits. */
import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { forgeKind, githubApi } from "./forges.ts";
import type { PushAuth } from "./git.ts";
import type { Remote } from "./remote.ts";

/** Environment variables that configure GitHub App push authentication. */
export const PUSH_APP_ENV = ["AUTOREVIEW_PUSH_APP_ID", "AUTOREVIEW_PUSH_APP_PRIVATE_KEY"] as const;

const API_VERSION = "2022-11-28";
const TOKEN_TIMEOUT_MS = 30_000;
const REVOKE_TIMEOUT_MS = 15_000;

export interface PushAppOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
  /** Mask a newly minted token in CI logs; defaults to GitHub Actions' `::add-mask::`. */
  mask?: (token: string) => void;
}

/**
 * Create a short-lived RS256 JWT authenticating a GitHub App.
 * Backdates `iat` by 60s for clock skew and sets `exp` to 9 minutes (under GitHub's 10-minute cap).
 */
export function appJwt(
  appId: string,
  privateKey: KeyObject,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64Url(
    JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: appId }),
  );
  const input = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256").update(input).sign(privateKey);
  return `${input}.${signature.toString("base64url")}`;
}

/**
 * Configure on-demand GitHub App push credentials from the environment, or return `undefined`
 * when neither push-app variable is set. Fails fast on partial config, non-GitHub forges, or
 * malformed keys so misconfiguration surfaces at startup instead of after deliberation.
 */
export function githubAppPushAuth(
  remote: Remote,
  options: PushAppOptions = {},
): PushAuth | undefined {
  const env = options.env ?? process.env;
  const appId = env.AUTOREVIEW_PUSH_APP_ID?.trim() ?? "";
  const rawKey = env.AUTOREVIEW_PUSH_APP_PRIVATE_KEY?.trim() ?? "";
  if (!appId && !rawKey) {
    return undefined;
  } else if (!appId || !rawKey) {
    throw new Error("both push-app-id and push-app-private-key must be set together");
  } else if (forgeKind(remote, env) !== "github") {
    throw new Error("push-app-id and push-app-private-key are only supported on GitHub");
  } else if (/\s/.test(appId)) {
    throw new Error("push-app-id must not contain whitespace");
  }

  // Validate the PEM private key up front and ensure it can sign RS256 JWTs
  const privateKey = parseRsaPrivateKey(rawKey);
  const { api } = githubApi(remote, env);
  const http = options.fetch ?? fetch;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const mask =
    options.mask ??
    ((token: string) => {
      if (env.GITHUB_ACTIONS === "true") {
        process.stdout.write(`::add-mask::${token}\n`);
      }
    });
  let installationId: number | undefined;

  async function resolveInstallation(jwt: string): Promise<number> {
    if (installationId !== undefined) {
      return installationId;
    }
    const url = `${api}/repos/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}/installation`;
    const response = await http(url, {
      headers: appHeaders(jwt),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = await errorDetail(response);
      throw new Error(
        `GitHub App installation lookup failed for ${remote.owner}/${remote.repo} (HTTP ${response.status})${detail}`,
      );
    }
    const data = (await response.json()) as { id?: unknown };
    if (typeof data.id !== "number" || !Number.isInteger(data.id) || data.id <= 0) {
      throw new Error("GitHub App installation lookup returned no valid installation ID");
    }
    installationId = data.id;
    return installationId;
  }

  async function revoke(token: string): Promise<void> {
    try {
      const response = await http(`${api}/installation/token`, {
        method: "DELETE",
        headers: appHeaders(token),
        signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
      });
      if (!response.ok && response.status !== 204) {
        options.log?.(`could not revoke GitHub App push token (HTTP ${response.status})`);
      }
    } catch (error) {
      options.log?.(
        `could not revoke GitHub App push token: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    remoteUrl: `${remote.url}/${remote.owner}/${remote.repo}.git`,
    async acquire() {
      // Mint a fresh installation token scoped solely to contents:write on this repository
      const jwt = appJwt(appId, privateKey, now());
      const id = await resolveInstallation(jwt);
      const response = await http(`${api}/app/installations/${id}/access_tokens`, {
        method: "POST",
        headers: { ...appHeaders(jwt), "Content-Type": "application/json" },
        body: JSON.stringify({
          repositories: [remote.repo],
          permissions: { contents: "write" },
        }),
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      });
      if (!response.ok) {
        const detail = await errorDetail(response);
        throw new Error(`GitHub App push token request failed (HTTP ${response.status})${detail}`);
      }
      const data = (await response.json()) as { token?: unknown };
      if (typeof data.token !== "string" || !data.token) {
        throw new Error("GitHub App push token response contained no token");
      }
      const token = data.token;
      mask(token);
      return {
        username: "x-access-token",
        token,
        release: () => revoke(token),
      };
    },
  };
}

function parseRsaPrivateKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error("push-app-private-key is not a valid PEM private key");
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error("push-app-private-key must be an RSA private key");
  }
  return key;
}

function appHeaders(bearer: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${bearer}`,
    "X-GitHub-Api-Version": API_VERSION,
    "User-Agent": "autoreview",
  };
}

async function errorDetail(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: unknown };
    if (typeof body.message === "string" && body.message.trim()) {
      return `: ${body.message.trim()}`;
    }
  } catch {
    // Ignore non-JSON error bodies
  }
  return "";
}

function base64Url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}
