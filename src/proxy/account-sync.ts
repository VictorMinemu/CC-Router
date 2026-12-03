import { statSync } from "fs";
import { readAccountsFileStrict, serialize } from "../config/manager.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";
import type { TokenPool } from "./token-pool.js";

/**
 * accounts.json is the single source of truth. The CLI edits it while the proxy
 * runs (`accounts login`, `add`, `remove`), so the proxy reloads it instead of
 * trusting the copy it read at startup.
 */
export interface AccountSyncTargets {
  pool: TokenPool;
  openAIAccounts: OpenAISubscriptionAccount[];
  path: string;
}

export interface AccountSyncResult {
  added: string[];
  removed: string[];
  reauthenticated: string[];
}

const DEFAULT_INTERVAL_MS = 3_000;

function sameSettings(a: { enabled: boolean; sessionLimitPercent: number; weeklyLimitPercent: number }, b: typeof a): boolean {
  return a.enabled === b.enabled &&
    a.sessionLimitPercent === b.sessionLimitPercent &&
    a.weeklyLimitPercent === b.weeklyLimitPercent;
}

/**
 * Reconcile the in-memory pools with accounts.json. Arrays are mutated in place
 * because the pool, the refresh loops and the routes share them by reference.
 *
 * Tokens are only taken from disk when the refresh token there differs from
 * the one the proxy last read or wrote (`diskRefreshToken`): that means
 * someone signed in again outside the proxy. A failed write by the proxy leaves
 * the two equal, so a stale file never replaces fresher in-memory tokens.
 */
export function syncAccountsFromDisk(targets: AccountSyncTargets): AccountSyncResult {
  const result: AccountSyncResult = { added: [], removed: [], reauthenticated: [] };
  const { pool, openAIAccounts, path } = targets;

  // Throws on a malformed file; the caller keeps the current accounts.
  const disk = readAccountsFileStrict(path);
  const diskAnthropic = disk.anthropic;
  const diskAnthropicById = new Map(diskAnthropic.map(a => [a.id, a]));

  for (const account of [...pool.getAll()]) {
    if (!diskAnthropicById.has(account.id)) {
      pool.removeAccount(account.id);
      result.removed.push(account.id);
    }
  }

  for (const disk of diskAnthropic) {
    const live = pool.findById(disk.id);
    if (!live) {
      pool.addAccount(serialize([disk])[0]);
      result.added.push(disk.id);
      continue;
    }
    if (disk.tokens.refreshToken !== live.diskRefreshToken) {
      live.tokens = { ...disk.tokens };
      live.diskRefreshToken = disk.tokens.refreshToken;
      live.healthy = true;
      live.needsLogin = false;
      live.lastError = undefined;
      live.consecutiveErrors = 0;
      result.reauthenticated.push(disk.id);
    }
    if (!sameSettings(live, disk)) {
      pool.updateAccount(disk.id, {
        enabled: disk.enabled,
        sessionLimitPercent: disk.sessionLimitPercent,
        weeklyLimitPercent: disk.weeklyLimitPercent,
      });
    }
  }

  const diskOpenAI = disk.openai;
  const diskOpenAIById = new Map(diskOpenAI.map(a => [a.id, a]));

  for (let i = openAIAccounts.length - 1; i >= 0; i--) {
    const account = openAIAccounts[i];
    if (!diskOpenAIById.has(account.id)) {
      openAIAccounts.splice(i, 1);
      result.removed.push(account.id);
    }
  }

  for (const disk of diskOpenAI) {
    const live = openAIAccounts.find(a => a.id === disk.id);
    if (!live) {
      openAIAccounts.push({ ...disk, requestCount: 0 });
      result.added.push(disk.id);
      continue;
    }
    if (disk.refreshToken !== live.diskRefreshToken) {
      live.accessToken = disk.accessToken;
      live.refreshToken = disk.refreshToken;
      live.expiresAt = disk.expiresAt;
      live.diskRefreshToken = disk.refreshToken;
      live.healthy = true;
      live.needsLogin = false;
      live.lastError = undefined;
      live.usageLimits = undefined;
      result.reauthenticated.push(disk.id);
    }
    live.enabled = disk.enabled;
  }

  return result;
}

function fileSignature(path: string): string | null {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

/**
 * Poll accounts.json (a cheap stat) and reconcile when it changes. Polling is
 * used instead of fs.watch because the file is replaced by an atomic rename,
 * which fs.watch reports inconsistently across platforms.
 */
export function startAccountSync(
  targets: AccountSyncTargets,
  onChange: (result: AccountSyncResult) => void = () => {},
  intervalMs = DEFAULT_INTERVAL_MS,
): () => void {
  let last = fileSignature(targets.path);
  const timer = setInterval(() => {
    const current = fileSignature(targets.path);
    // A missing file is treated as "no change": deleting it by accident must not empty the pool.
    if (current === null || current === last) return;
    last = current;
    try {
      const result = syncAccountsFromDisk(targets);
      if (result.added.length || result.removed.length || result.reauthenticated.length) onChange(result);
    } catch (err) {
      console.error(`[accounts] accounts.json not reloaded, keeping current accounts: ${(err as Error).message}`);
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
