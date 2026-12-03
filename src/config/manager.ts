import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync } from "fs";
import { randomBytes } from "crypto";
import { CONFIG_DIR, ACCOUNTS_PATH, CONFIG_PATH } from "./paths.js";
import type { Account, AccountRecord } from "../proxy/types.js";
import { DEFAULT_RATE_LIMITS, ACCOUNT_USER_DEFAULTS, clampPercent } from "../proxy/types.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";
import type { ModelRoutingConfig } from "../protocol/model-ref.js";

export const DEFAULT_PROXY_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

export function ensureConfigDir(): void {
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true });
  }
}

export function accountsFileExists(path?: string): boolean {
  return existsSync(path ?? ACCOUNTS_PATH);
}

export function readAccountsRaw(): unknown[] {
  return readRawFromPath(ACCOUNTS_PATH);
}

function readRawFromPath(path: string): unknown[] {
  if (!existsSync(path)) return [];
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return [];
  }
}

/** Deserialize Account[] from an explicit file path */
export function readAccountsFromPath(path: string): Account[] {
  return deserialize(readRawFromPath(path) as AccountRecord[]);
}

// Escritura atómica: escribe a .tmp y renombra — evita JSON corrupto si el proceso muere mid-write
export function writeAccountsAtomic(data: unknown[]): void {
  ensureConfigDir();
  writeAccountsAtomicToPath(ACCOUNTS_PATH, data);
}

function writeAccountsAtomicToPath(path: string, data: unknown[]): void {
  const tmp = path + ".tmp";
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf-8");
  renameSync(tmp, path);
}

/**
 * Insert or replace one account record, leaving every other record untouched.
 * Records match on id and provider (a missing provider means Anthropic).
 */
export function upsertAccountRecord(record: AccountRecord, path = ACCOUNTS_PATH): void {
  if (path === ACCOUNTS_PATH) ensureConfigDir();
  const existing = readRawFromPath(path) as AccountRecord[];
  const provider = normalizeAccountProvider(record);
  const next = [
    ...existing.filter(a => !(a.id === record.id && normalizeAccountProvider(a) === provider)),
    record,
  ];
  writeAccountsAtomicToPath(path, next);
}

export function removeAccountRecordById(id: string, path = ACCOUNTS_PATH, provider?: AccountProvider): AccountRecord | null {
  if (path === ACCOUNTS_PATH) ensureConfigDir();
  const existing = readRawFromPath(path) as AccountRecord[];
  const matches = (a: AccountRecord) => a.id === id && (provider === undefined || normalizeAccountProvider(a) === provider);
  const removed = existing.find(matches) ?? null;
  if (!removed) return null;

  writeAccountsAtomicToPath(path, existing.filter(a => !matches(a)));
  return removed;
}

/**
 * Read-modify-write of a single record. The proxy and the CLI both write
 * accounts.json, so nothing may rewrite the whole file from an in-memory copy:
 * that would undo accounts added, removed or re-authenticated in the meantime.
 *
 * Returns false when the record is no longer on disk (removed by the CLI), so a
 * late token refresh never brings a deleted account back.
 */
export function patchAccountRecord(
  provider: AccountProvider,
  id: string,
  patch: Partial<Omit<AccountRecord, "id" | "provider">>,
  path = ACCOUNTS_PATH,
): boolean {
  const records = readRawFromPath(path) as AccountRecord[];
  const index = records.findIndex(a => a.id === id && normalizeAccountProvider(a) === provider);
  if (index === -1) return false;
  const next = [...records];
  next[index] = { ...records[index], ...patch };
  writeAccountsAtomicToPath(path, next);
  return true;
}

export type AccountProvider = "anthropic_subscription" | "openai_subscription";

function normalizeAccountProvider(record: AccountRecord): AccountProvider {
  return record.provider === "openai_subscription"
    ? "openai_subscription"
    : "anthropic_subscription";
}

export function migrateLegacyAccountProviders(path = ACCOUNTS_PATH): boolean {
  const records = readRawFromPath(path) as AccountRecord[];
  let changed = false;
  const migrated = records.map(record => {
    if (record.provider !== undefined) return record;
    changed = true;
    return { ...record, provider: "anthropic_subscription" as const };
  });
  if (changed) writeAccountsAtomicToPath(path, migrated);
  return changed;
}

export function setProviderAccountsEnabled(
  provider: AccountProvider,
  enabled: boolean,
  path = ACCOUNTS_PATH,
): number {
  const records = readRawFromPath(path) as AccountRecord[];
  let changed = 0;
  const next = records.map(record => {
    if (normalizeAccountProvider(record) !== provider) return record;
    changed++;
    return { ...record, provider: normalizeAccountProvider(record), enabled };
  });
  if (changed > 0) writeAccountsAtomicToPath(path, next);
  return changed;
}

/** Deserialize flat AccountRecord[] from the default path into runtime Account[] */
export function loadAccounts(): Account[] {
  return deserialize(readAccountsRaw() as AccountRecord[]);
}

/**
 * Parse accounts.json for a live reload. Unlike the loaders above, it throws on
 * a missing, unreadable or malformed file, so a typo never empties the pool.
 */
export function readAccountsFileStrict(path = ACCOUNTS_PATH): {
  anthropic: Account[];
  openai: OpenAISubscriptionAccount[];
} {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
  if (!Array.isArray(parsed)) throw new Error("accounts.json must contain a JSON array");
  const records = parsed as AccountRecord[];
  return { anthropic: deserialize(records), openai: openAIAccountsFromRecords(records) };
}

/** Load OpenAI ChatGPT/Codex subscription accounts without mixing them into the Anthropic pool. */
export function loadOpenAIAccounts(path?: string): OpenAISubscriptionAccount[] {
  return openAIAccountsFromRecords(readRawFromPath(path ?? ACCOUNTS_PATH) as AccountRecord[]);
}

function openAIAccountsFromRecords(records: AccountRecord[]): OpenAISubscriptionAccount[] {
  return records
    .filter(a => a.provider === "openai_subscription")
    .map(a => ({
      id: a.id,
      provider: "openai_subscription" as const,
      accessToken: a.accessToken,
      refreshToken: a.refreshToken,
      expiresAt: a.expiresAt,
      enabled: a.enabled !== false,
      healthy: true,
      diskRefreshToken: a.refreshToken,
    }));
}

// ─── Proxy config (password, future settings) ─────────────────────────────────

/**
 * Client mode config — when present, this machine is acting as a CLIENT to a
 * remote (or local) CC-Router instance instead of running its own proxy.
 * Claude Code's ANTHROPIC_BASE_URL points at `remoteUrl`; Claude Desktop
 * (optionally) is intercepted via mitmproxy and redirected to the same URL.
 */
export interface ClientConfig {
  /** Full URL of the CC-Router server, e.g. "http://192.168.1.50:3456" or "https://proxy.example.com" */
  remoteUrl: string;
  /** Optional Bearer secret for authenticating against the remote proxy */
  remoteSecret?: string;
  /** True once `cc-router client connect --desktop` has successfully provisioned mitmproxy */
  desktopEnabled?: boolean;
  /** True when the mitmproxy interceptor is installed as an OS service (auto-starts on boot) */
  desktopAutoStart?: boolean;
}

/** Persisted run preferences — asked once on first `cc-router start`, reused afterwards. */
export interface RunPreferences {
  /** How the proxy runs: foreground terminal, detached background, or OS-level auto-start service */
  mode: "foreground" | "background" | "service";
  /** Bind to 0.0.0.0 (true) vs 127.0.0.1 (false) — true when serving other devices on the network */
  serverMode: boolean;
  /** Port to listen on (default 3456) */
  port: number;
  /** Automatically configure Claude Code (~/.claude/settings.json) to use the proxy on start */
  configureClaudeCode?: boolean;
}

export interface ProxyConfig {
  proxySecret?: string;
  /** External HTTP(S) origin for web dashboard links. */
  statusPublicUrl?: string;
  /** Upstream proxy request timeout in milliseconds. Default: 300000 (5 minutes). */
  proxyRequestTimeoutMs?: number;
  /** Deprecated typo-compatible alias for proxyRequestTimeoutMs. */
  proxyRequesTime?: number;
  /** Auto-update on patch/minor releases. Default: true (enabled). Set to false to disable. */
  autoUpdate?: boolean;
  /** Default and alias model routing for Claude and OpenAI subscription providers. */
  modelRouting?: ModelRoutingConfig;
  /** Present only when this machine is in "client" mode (connected to a remote CC-Router) */
  client?: ClientConfig;
  /** Run preferences — asked once on first start, reused on subsequent starts */
  runPreferences?: RunPreferences;
}

export function readConfig(): ProxyConfig {
  if (!existsSync(CONFIG_PATH)) return {};
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as ProxyConfig;
  } catch (err) {
    console.warn(`Warning: ${CONFIG_PATH} contains invalid JSON: ${(err as Error).message}`);
    try {
      const backupPath = CONFIG_PATH + ".bak";
      copyFileSync(CONFIG_PATH, backupPath);
      console.warn(`  Backup saved to ${backupPath}`);
    } catch { /* best-effort backup */ }
    console.warn(`  Using default configuration for this session.`);
    return {};
  }
}

export function getProxyRequestTimeoutMs(): number {
  const { proxyRequestTimeoutMs, proxyRequesTime } = readConfig();
  const timeoutMs = proxyRequestTimeoutMs ?? proxyRequesTime;
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_PROXY_REQUEST_TIMEOUT_MS;
}

function normalizeProxyConfig(cfg: ProxyConfig): ProxyConfig {
  const { proxyRequesTime, ...normalized } = cfg;
  const timeoutMs = normalized.proxyRequestTimeoutMs ?? proxyRequesTime;
  normalized.proxyRequestTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_PROXY_REQUEST_TIMEOUT_MS;
  return normalized;
}

export function writeConfig(cfg: ProxyConfig): void {
  ensureConfigDir();
  const tmp = CONFIG_PATH + ".tmp";
  writeFileSync(tmp, JSON.stringify(normalizeProxyConfig(cfg), null, 2), "utf-8");
  renameSync(tmp, CONFIG_PATH);
}

export function generateProxySecret(): string {
  return "cc-rtr-" + randomBytes(16).toString("hex");
}

// ─── Accounts ─────────────────────────────────────────────────────────────────

function deserialize(records: AccountRecord[]): Account[] {
  return records.filter(a => a.provider === undefined || a.provider === "anthropic_subscription").map(a => ({
    id: a.id,
    tokens: {
      accessToken: a.accessToken,
      refreshToken: a.refreshToken,
      expiresAt: a.expiresAt,
      scopes: a.scopes ?? ["user:inference", "user:profile"],
    },
    healthy: true,
    busy: false,
    requestCount: 0,
    errorCount: 0,
    lastUsed: 0,
    lastRefresh: 0,
    consecutiveErrors: 0,
    rateLimits: { ...DEFAULT_RATE_LIMITS },
    enabled: a.enabled !== false,                         // default true
    sessionLimitPercent: a.sessionLimitPercent !== undefined
      ? clampPercent(a.sessionLimitPercent)
      : ACCOUNT_USER_DEFAULTS.sessionLimitPercent,
    weeklyLimitPercent: a.weeklyLimitPercent !== undefined
      ? clampPercent(a.weeklyLimitPercent)
      : ACCOUNT_USER_DEFAULTS.weeklyLimitPercent,
    diskRefreshToken: a.refreshToken,
  }));
}

/** Serialize runtime Account[] back to the flat on-disk AccountRecord[] shape. */
export function serialize(accounts: Account[]): AccountRecord[] {
  return accounts.map(a => ({
    id: a.id,
    provider: "anthropic_subscription",
    accessToken: a.tokens.accessToken,
    refreshToken: a.tokens.refreshToken,
    expiresAt: a.tokens.expiresAt,
    scopes: a.tokens.scopes,
    enabled: a.enabled,
    sessionLimitPercent: a.sessionLimitPercent,
    weeklyLimitPercent: a.weeklyLimitPercent,
  }));
}
