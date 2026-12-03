import type { ProviderAccount } from "../types.js";
import { patchAccountRecord } from "../../config/manager.js";
import { ACCOUNTS_PATH } from "../../config/paths.js";

const TOKEN_ENDPOINT = "https://auth.openai.com/oauth/token";
/** Codex CLI OAuth client. The token endpoint rejects refreshes without it ("Missing 'client_id'"). */
export const OPENAI_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const REFRESH_SCOPE = "openid profile email";
const REFRESH_BUFFER_MS = 10 * 60 * 1000;
const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const FALLBACK_LIFETIME_MS = 60 * 60 * 1000;

const refreshLocks = new Map<string, Promise<boolean>>();

interface OpenAIRefreshResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  token_type?: string;
}

export type OpenAISubscriptionAccount = ProviderAccount & {
  provider: "openai_subscription";
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  /** False after a failed refresh, until a refresh or a new login succeeds. */
  healthy?: boolean;
  /** The refresh token was rejected. Only a new login fixes it. */
  needsLogin?: boolean;
  lastError?: string;
  requestCount?: number;
  lastUsed?: number;
  lastRefresh?: number;
  /** Refresh token as last read from or written to accounts.json. */
  diskRefreshToken?: string;
  /** Subscription usage from the last ChatGPT backend response. Runtime only, never persisted. */
  usageLimits?: CodexUsageLimits;
};

export interface CodexUsageWindow {
  usedPercent: number;
  windowMinutes: number;
  /** Unix time in seconds, or 0 when unknown. */
  resetAt: number;
}

export interface CodexUsageLimits {
  plan: string;
  primary: CodexUsageWindow | null;
  secondary: CodexUsageWindow | null;
  lastUpdated: number;
}

/** Persists one account after a refresh. */
export type PersistOpenAIAccount = (account: OpenAISubscriptionAccount) => void;

export function needsOpenAIRefresh(account: Pick<OpenAISubscriptionAccount, "expiresAt">): boolean {
  return account.expiresAt - Date.now() < REFRESH_BUFFER_MS;
}

export function openAIReloginHint(id: string): string {
  return `sign in again: cc-router accounts login-openai --id ${id}`;
}

export async function refreshOpenAISubscriptionToken(account: OpenAISubscriptionAccount): Promise<boolean> {
  const existing = refreshLocks.get(account.id);
  if (existing) return existing;

  const promise = doRefresh(account);
  refreshLocks.set(account.id, promise);
  try {
    return await promise;
  } finally {
    refreshLocks.delete(account.id);
  }
}

/** Write one account's rotated tokens to disk without touching any other record. */
export function persistOpenAIAccountTokens(account: OpenAISubscriptionAccount, path = ACCOUNTS_PATH): boolean {
  const written = patchAccountRecord("openai_subscription", account.id, {
    accessToken: account.accessToken,
    refreshToken: account.refreshToken,
    expiresAt: account.expiresAt,
  }, path);
  if (written) account.diskRefreshToken = account.refreshToken;
  return written;
}

export async function prepareOpenAIAccountForRequest(
  account: OpenAISubscriptionAccount,
  persist: PersistOpenAIAccount = (a) => { persistOpenAIAccountTokens(a); },
): Promise<boolean> {
  if (!needsOpenAIRefresh(account)) return true;
  // A rejected refresh token is not retried on every request; a new login clears it.
  if (account.needsLogin) return false;

  const ok = await refreshOpenAISubscriptionToken(account);
  if (ok) persist(account);
  return ok;
}

export function startOpenAIRefreshLoop(
  accounts: OpenAISubscriptionAccount[],
  persist: PersistOpenAIAccount = (a) => { persistOpenAIAccountTokens(a); },
): () => void {
  const check = async () => {
    for (const account of [...accounts]) {
      await prepareOpenAIAccountForRequest(account, persist);
    }
  };

  const timer = setInterval(() => { check().catch(console.error); }, CHECK_INTERVAL_MS);
  timer.unref?.();
  queueMicrotask(() => { check().catch(console.error); });

  return () => clearInterval(timer);
}

function jwtExpiry(token: string): number | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")) as { exp?: unknown };
    return typeof claims.exp === "number" && Number.isFinite(claims.exp) ? claims.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** Errors that mean the refresh token is dead, as opposed to a transient outage. */
const REVOKED_CODES = new Set(["invalid_grant", "invalid_refresh_token", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated"]);

function errorCode(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: unknown; code?: unknown };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error && typeof parsed.error === "object") {
      const code = (parsed.error as { code?: unknown }).code;
      if (typeof code === "string") return code;
    }
    return typeof parsed.code === "string" ? parsed.code : "";
  } catch {
    return "";
  }
}

function markFailed(account: OpenAISubscriptionAccount, message: string, needsLogin: boolean): void {
  account.healthy = false;
  account.needsLogin = needsLogin;
  account.lastError = message;
  console.error(`  [${account.id}] ${message}`);
}

async function doRefresh(account: OpenAISubscriptionAccount): Promise<boolean> {
  let res: Response;
  try {
    res = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: OPENAI_CODEX_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: account.refreshToken,
        scope: REFRESH_SCOPE,
      }),
    });
  } catch (err) {
    markFailed(account, `token refresh failed (${(err as Error).message}) — will retry`, false);
    return false;
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const code = errorCode(text);
    const revoked = (res.status === 400 || res.status === 401) && REVOKED_CODES.has(code);
    markFailed(
      account,
      revoked
        ? `refresh token rejected (${code}) — ${openAIReloginHint(account.id)}`
        : `token refresh failed (HTTP ${res.status}${code ? `, ${code}` : ""}) — will retry`,
      revoked,
    );
    return false;
  }

  const data = await res.json() as OpenAIRefreshResponse;
  if (typeof data.access_token !== "string" || data.access_token.length === 0) {
    markFailed(account, "token refresh returned no access token — will retry", false);
    return false;
  }
  account.accessToken = data.access_token;
  account.refreshToken = data.refresh_token ?? account.refreshToken;
  account.expiresAt = typeof data.expires_in === "number"
    ? Date.now() + data.expires_in * 1000
    : jwtExpiry(data.access_token) ?? Date.now() + FALLBACK_LIFETIME_MS;
  account.healthy = true;
  account.needsLogin = false;
  account.lastError = undefined;
  account.lastRefresh = Date.now();
  return true;
}
