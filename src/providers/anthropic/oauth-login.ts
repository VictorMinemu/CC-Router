import { createHash, randomBytes } from "crypto";
import type { OAuthTokens } from "../../proxy/types.js";
import { CLAUDE_CODE_CLIENT_ID, CLAUDE_TOKEN_ENDPOINT } from "../../proxy/token-refresher.js";

/**
 * Claude subscription sign-in with the manual-code redirect Claude Code uses
 * for headless logins: the user opens the URL on any device, approves, and
 * pastes back the code the success page shows. No local callback server, so it
 * works over SSH on a VPS.
 *
 * The proxy gets its own grant instead of sharing Claude Code's. Refresh
 * tokens rotate on every refresh, so two programs refreshing the same grant
 * invalidate each other.
 */
export const CLAUDE_AUTHORIZE_URL = "https://claude.com/cai/oauth/authorize";
export const CLAUDE_MANUAL_REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";
export const CLAUDE_LOGIN_SCOPES = ["user:profile", "user:inference", "user:sessions:claude_code"];

type FetchImpl = typeof fetch;

export interface ClaudeLoginRequest {
  url: string;
  codeVerifier: string;
  state: string;
}

export interface ClaudeLoginResult {
  tokens: OAuthTokens;
  email?: string;
}

function base64url(buf: Buffer): string {
  return buf.toString("base64url");
}

export function createClaudeLoginRequest(): ClaudeLoginRequest {
  const codeVerifier = base64url(randomBytes(32));
  const codeChallenge = base64url(createHash("sha256").update(codeVerifier).digest());
  const state = base64url(randomBytes(32));

  const url = new URL(CLAUDE_AUTHORIZE_URL);
  url.searchParams.append("code", "true");
  url.searchParams.append("client_id", CLAUDE_CODE_CLIENT_ID);
  url.searchParams.append("response_type", "code");
  url.searchParams.append("redirect_uri", CLAUDE_MANUAL_REDIRECT_URI);
  url.searchParams.append("scope", CLAUDE_LOGIN_SCOPES.join(" "));
  url.searchParams.append("code_challenge", codeChallenge);
  url.searchParams.append("code_challenge_method", "S256");
  url.searchParams.append("state", state);

  return { url: url.toString(), codeVerifier, state };
}

/**
 * Accept what the user pastes: `code#state` (what the success page shows), a
 * bare code, or the full callback URL.
 */
export function parseClaudeAuthCode(input: string, expectedState: string): string {
  const trimmed = input.trim();
  let code = trimmed;
  let state: string | undefined;

  if (/^https?:\/\//i.test(trimmed)) {
    const url = new URL(trimmed);
    code = url.searchParams.get("code") ?? "";
    state = url.searchParams.get("state") ?? undefined;
  } else if (trimmed.includes("#")) {
    [code, state] = trimmed.split("#", 2);
  }

  if (!code) throw new Error("No authorization code found in what was pasted");
  if (state !== undefined && state !== expectedState) {
    throw new Error("The pasted code belongs to a different login attempt. Start again and paste the newest code.");
  }
  return code;
}

interface TokenExchangeResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  account?: { email_address?: string };
}

export async function exchangeClaudeAuthCode(opts: {
  code: string;
  codeVerifier: string;
  state: string;
  fetchImpl?: FetchImpl;
  now?: () => number;
}): Promise<ClaudeLoginResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;

  const res = await fetchImpl(CLAUDE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      code: opts.code,
      redirect_uri: CLAUDE_MANUAL_REDIRECT_URI,
      client_id: CLAUDE_CODE_CLIENT_ID,
      code_verifier: opts.codeVerifier,
      state: opts.state,
    }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const hint = res.status === 400 || res.status === 401
      ? " The code is single-use and expires quickly — start the login again."
      : "";
    throw new Error(`Claude token exchange failed (HTTP ${res.status}): ${text.slice(0, 200)}${hint}`);
  }

  const data = await res.json() as TokenExchangeResponse;
  if (!data.access_token || !data.refresh_token) {
    throw new Error("Claude token exchange returned no access or refresh token");
  }

  return {
    tokens: {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: now() + (data.expires_in ?? 8 * 60 * 60) * 1000,
      scopes: data.scope ? data.scope.split(" ").filter(Boolean) : CLAUDE_LOGIN_SCOPES,
    },
    ...(data.account?.email_address ? { email: data.account.email_address } : {}),
  };
}
