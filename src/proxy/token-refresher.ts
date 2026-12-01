import type { Account, RefreshResponse } from "./types.js";
import { patchAccountRecord } from "../config/manager.js";
import { ACCOUNTS_PATH } from "../config/paths.js";
import { logRefresh } from "./logger.js";
import { stats } from "./stats.js";

/**
 * Official Claude Code CLI client_id for the OAuth PKCE flow.
 * Source: extracted from Claude Code auth flow.
 * Update this if Anthropic changes it in a future Claude Code version.
 */
export const CLAUDE_CODE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

/** OAuth token endpoint, used for both refresh and code exchange. */
export const CLAUDE_TOKEN_ENDPOINT = "https://claude.ai/v1/oauth/token";

/** Refresh 10 minutes before expiry */
const REFRESH_BUFFER_MS = 10 * 60 * 1000;

/** Check every 5 minutes */
const CHECK_INTERVAL_MS = 5 * 60 * 1000;

/** Per-account refresh locks — prevent concurrent refreshes for the same account */
const refreshLocks = new Map<string, Promise<boolean>>();

export function needsRefresh(account: Account): boolean {
  return (account.tokens.expiresAt - Date.now()) < REFRESH_BUFFER_MS;
}

export function reloginHint(id: string): string {
  return `sign in again: cc-router accounts login --id ${id}`;
}

export async function refreshAccountToken(account: Account): Promise<boolean> {
  // Deduplicate concurrent refresh calls for the same account
  const existing = refreshLocks.get(account.id);
  if (existing) return existing;

  const promise = _doRefresh(account);
  refreshLocks.set(account.id, promise);
  try {
    return await promise;
  } finally {
    refreshLocks.delete(account.id);
  }
}

/** OAuth errors that mean the refresh token itself is dead, not a transient outage. */
function isRevokedGrant(status: number, body: string): boolean {
  if (status !== 400 && status !== 401) return false;
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    const code = typeof parsed.error === "string" ? parsed.error : "";
    return code === "invalid_grant" || code === "unauthorized_client";
  } catch {
    return /invalid_grant/.test(body);
  }
}

function markFailed(account: Account, message: string, needsLogin: boolean): void {
  account.consecutiveErrors++;
  account.healthy = false;
  account.needsLogin = needsLogin;
  account.lastError = message;
}

async function _doRefresh(account: Account): Promise<boolean> {
  try {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: account.tokens.refreshToken,
      client_id: CLAUDE_CODE_CLIENT_ID,
    });

    const res = await fetch(CLAUDE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });

    if (!res.ok) {
      const text = await res.text();
      logRefresh(account.id, false);
      const revoked = isRevokedGrant(res.status, text);
      const message = revoked
        ? `refresh token rejected (revoked, or used by another client) — ${reloginHint(account.id)}`
        : `token refresh failed (HTTP ${res.status}) — will retry`;
      console.error(`  [${account.id}] ${message}: ${text.slice(0, 200)}`);
      markFailed(account, message, revoked);
      return false;
    }

    const data: RefreshResponse = await res.json() as RefreshResponse;

    // CRITICAL: refresh_token ROTATES — save the new one immediately or lose access permanently
    account.tokens.accessToken = data.access_token;
    account.tokens.refreshToken = data.refresh_token;
    account.tokens.expiresAt = Date.now() + data.expires_in * 1000;
    account.tokens.scopes = data.scope.split(" ");
    account.healthy = true;
    account.needsLogin = false;
    account.lastError = undefined;
    account.consecutiveErrors = 0;
    account.lastRefresh = Date.now();

    stats.totalRefreshes++;
    stats.addLog({ ts: Date.now(), accountId: account.id, model: "-", type: "refresh" });

    const expiresInMin = Math.round(data.expires_in / 60);
    logRefresh(account.id, true, expiresInMin);
    return true;
  } catch (err) {
    logRefresh(account.id, false);
    const message = `token refresh failed (${(err as Error).message}) — will retry`;
    console.error(`  [${account.id}] ${message}`);
    markFailed(account, message, false);
    return false;
  }
}

/**
 * Persist one account's tokens without touching any other record or field.
 * Call after every successful refresh, since the refresh token ROTATES.
 * A record removed from disk is not recreated.
 */
export function persistAccountTokens(account: Account, path = ACCOUNTS_PATH): boolean {
  const written = patchAccountRecord("anthropic_subscription", account.id, {
    accessToken: account.tokens.accessToken,
    refreshToken: account.tokens.refreshToken,
    expiresAt: account.tokens.expiresAt,
    scopes: account.tokens.scopes,
  }, path);
  if (written) account.diskRefreshToken = account.tokens.refreshToken;
  return written;
}

/** Persist the user-controlled settings (enabled, usage caps) of one account. */
export function persistAccountSettings(account: Account, path = ACCOUNTS_PATH): boolean {
  return patchAccountRecord("anthropic_subscription", account.id, {
    enabled: account.enabled,
    sessionLimitPercent: account.sessionLimitPercent,
    weeklyLimitPercent: account.weeklyLimitPercent,
  }, path);
}

/**
 * Refresh when due and persist the rotated tokens. A rejected refresh token is
 * not retried on every request; a new login (picked up from disk) clears it.
 */
export async function refreshAndPersist(account: Account, path = ACCOUNTS_PATH): Promise<boolean> {
  if (!needsRefresh(account)) return true;
  if (account.needsLogin) return false;
  const ok = await refreshAccountToken(account);
  if (ok) persistAccountTokens(account, path);
  return ok;
}

/**
 * Background refresh loop: checks every 5 minutes and refreshes any
 * token expiring within the REFRESH_BUFFER_MS window. Reads the live array on
 * each pass, so accounts added or removed later are picked up.
 */
export function startRefreshLoop(accounts: Account[], path = ACCOUNTS_PATH): () => void {
  const check = async () => {
    for (const account of [...accounts]) {
      await refreshAndPersist(account, path);
    }
  };

  // Run immediately on startup (catches already-expired tokens)
  check().catch(console.error);

  const timer = setInterval(() => { check().catch(console.error); }, CHECK_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
