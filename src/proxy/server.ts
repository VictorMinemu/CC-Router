import express from "express";
import { createProxyMiddleware } from "http-proxy-middleware";
import { existsSync } from "fs";
import { ServerResponse } from "http";
import type { IncomingMessage } from "http";
import type { Socket } from "net";
import type { Request } from "express";
import { TokenPool, EmptyPoolError } from "./token-pool.js";
import { needsRefresh, refreshAccountToken, saveAccounts, startRefreshLoop } from "./token-refresher.js";
import { loadAccounts, loadOpenAIAccounts, saveOpenAIAccounts, accountsFileExists, readAccountsFromPath, readConfig, writeConfig, serialize, getProxyRequestTimeoutMs, migrateLegacyAccountProviders, setProviderAccountsEnabled } from "../config/manager.js";
import { checkForUpdate, performUpdate, restartSelf } from "../utils/self-update.js";
import { trackEvent, startHeartbeat } from "../utils/telemetry.js";
import { loadTelemetryState } from "../config/telemetry.js";
import { logRoute, logError, logStartup } from "./logger.js";
import { stats } from "./stats.js";
import type { LogEntry } from "./stats.js";
import { DB_PATH, PROXY_PORT, LITELLM_URL } from "../config/paths.js";
import { createKeysSubsystem } from "../keys/bootstrap.js";
import { createKeyAuthMiddleware } from "./auth-middleware.js";
import { writePid, removePid } from "../daemon/pid.js";
import type { Account, AccountRateLimits, AccountRecord } from "./types.js";
import { createOpenAIAccountPicker } from "../providers/openai/account-pool.js";
import { prepareOpenAIAccountForRequest, startOpenAIRefreshLoop } from "../providers/openai/token-refresher.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";
import { mountResponsesRoutes } from "./responses-server.js";
import { mountMessagesCrossProviderRoute } from "./messages-cross-route.js";
import { mountModelsRoute } from "./models-server.js";
import { mountChatCompletionsRoute } from "./chat-completions-route.js";
import { mountImagesRoute } from "./images-route.js";
import type { ModelRoutingConfig } from "../protocol/model-ref.js";
import chalk from "chalk";

// Augment Request to carry the selected account and pending log entry
declare module "express-serve-static-core" {
  interface Request {
    _ccAccount?: Account;
    _ccKeyId?: string | null;
    _startTime?: number;
    _pendingLog?: Partial<LogEntry>;
  }
}

export interface ServerOptions {
  port?: number;
  /** Forward to LiteLLM. If not set, goes directly to Anthropic. */
  litellmUrl?: string;
  accountsPath?: string;
}

export interface HealthAccountView {
  id: string;
  provider: "anthropic_subscription" | "openai_subscription";
  enabled: boolean;
  healthy: boolean;
  busy: boolean;
  requestCount: number;
  errorCount: number;
  expiresInMs: number;
  lastUsedMs: number;
  lastRefreshMs: number;
  rateLimits?: AccountRateLimits;
  sessionLimitPercent?: number;
  weeklyLimitPercent?: number;
}

export interface OperationalStatus {
  mode: string;
  target: string;
  auth: { required: boolean };
  providers: {
    anthropic: ProviderOperationalStatus;
    openai: ProviderOperationalStatus;
  };
  endpoints: {
    health: string;
    accounts: string;
    messages: string;
    responses: string;
    models: string;
    images: string;
  };
  routing: {
    anthropicDefaultModel?: string;
    openAIDefaultModel?: string;
    anthropicAliases: string[];
    openAIAliases: string[];
  };
  capabilities: {
    anthropicMessages: boolean;
    openAIResponses: boolean;
    crossProviderMessages: boolean;
    dynamicModels: boolean;
    accountManagement: boolean;
    imageGeneration: boolean;
  };
}

export interface ProviderOperationalStatus {
  configured: boolean;
  accounts: number;
  healthy: number;
  enabled: number;
}

export function createOperationalStatus(opts: {
  mode: string;
  target: string;
  authRequired: boolean;
  accounts: HealthAccountView[];
  modelRouting?: ModelRoutingConfig;
}): OperationalStatus {
  const anthropicAccounts = opts.accounts.filter(a => a.provider === "anthropic_subscription");
  const openAIAccounts = opts.accounts.filter(a => a.provider === "openai_subscription");
  const modelRouting = opts.modelRouting ?? {};

  return {
    mode: opts.mode,
    target: opts.target,
    auth: { required: opts.authRequired },
    providers: {
      anthropic: providerStatus(anthropicAccounts),
      openai: providerStatus(openAIAccounts),
    },
    endpoints: {
      health: "/cc-router/health",
      accounts: "/cc-router/accounts",
      messages: "/v1/messages",
      responses: "/v1/responses",
      models: "/v1/models",
      images: "/v1/images/generations",
    },
    routing: {
      anthropicDefaultModel: modelRouting.anthropicDefaultModel,
      openAIDefaultModel: modelRouting.openAIDefaultModel,
      anthropicAliases: Object.keys(modelRouting.anthropicAliases ?? {}).sort(),
      openAIAliases: Object.keys(modelRouting.openAIAliases ?? {}).sort(),
    },
    capabilities: {
      anthropicMessages: anthropicAccounts.length > 0,
      openAIResponses: openAIAccounts.length > 0,
      crossProviderMessages: openAIAccounts.length > 0,
      dynamicModels: true,
      accountManagement: true,
      imageGeneration: openAIAccounts.length > 0,
    },
  };
}

export function createHealthAccountViews(
  anthropicAccounts: Account[],
  openAIAccounts: OpenAISubscriptionAccount[],
): HealthAccountView[] {
  return [
    ...anthropicAccounts.map(publicAnthropicAccountView),
    ...openAIAccounts.map(publicOpenAIAccountView),
  ];
}

function publicAnthropicAccountView(a: Account): HealthAccountView {
  return {
    id: a.id,
    provider: "anthropic_subscription",
    enabled: a.enabled,
    sessionLimitPercent: a.sessionLimitPercent,
    weeklyLimitPercent: a.weeklyLimitPercent,
    healthy: a.enabled !== false && a.healthy,
    busy: a.busy,
    requestCount: a.requestCount,
    errorCount: a.errorCount,
    expiresInMs: a.tokens.expiresAt - Date.now(),
    lastUsedMs: a.lastUsed,
    lastRefreshMs: a.lastRefresh,
    rateLimits: a.rateLimits,
  };
}

function publicOpenAIAccountView(a: OpenAISubscriptionAccount): HealthAccountView {
  const expiresInMs = a.expiresAt - Date.now();
  return {
    id: a.id,
    provider: "openai_subscription",
    enabled: a.enabled !== false,
    healthy: a.enabled !== false && expiresInMs > 0,
    busy: false,
    requestCount: 0,
    errorCount: 0,
    expiresInMs,
    lastUsedMs: 0,
    lastRefreshMs: 0,
  };
}

function providerStatus(accounts: HealthAccountView[]): ProviderOperationalStatus {
  return {
    configured: accounts.length > 0,
    accounts: accounts.length,
    healthy: accounts.filter(a => a.healthy).length,
    enabled: accounts.filter(a => a.enabled !== false).length,
  };
}

// Mutates entry and updates aggregate counters with token usage from Anthropic's
// response. Called asynchronously after the log entry is already stored,
// so the dashboard picks up the values on the next poll.
function applyInputUsage(entry: LogEntry, usage: Record<string, number>): void {
  entry.cacheReadTokens = usage["cache_read_input_tokens"] ?? 0;
  entry.cacheCreationTokens = usage["cache_creation_input_tokens"] ?? 0;
  entry.inputTokens = usage["input_tokens"] ?? 0;

  stats.totalCacheReadTokens += entry.cacheReadTokens;
  stats.totalCacheCreationTokens += entry.cacheCreationTokens;
  stats.totalInputTokens += entry.inputTokens;
}

function applyOutputUsage(entry: LogEntry, usage: Record<string, number>): void {
  entry.outputTokens = usage["output_tokens"] ?? 0;
  stats.totalOutputTokens += entry.outputTokens;
}

// ─── Rate limit header extraction ──────────────────────────────────────────

function inferPlan(requestsLimit: number): string {
  if (requestsLimit <= 0) return "";
  if (requestsLimit <= 100) return "Pro";
  if (requestsLimit <= 500) return "Max 5x";
  return "Max 20x";
}

function extractRateLimits(headers: Record<string, string | string[] | undefined>): AccountRateLimits | null {
  const h = (name: string) => String(headers[name] ?? "");
  const status = h("anthropic-ratelimit-unified-status");
  if (!status) return null; // No unified headers in this response

  const requestsLimit = parseInt(h("anthropic-ratelimit-requests-limit"), 10) || 0;

  return {
    status: status === "rate_limited" ? "rate_limited" : "allowed",
    fiveHourUtil: parseFloat(h("anthropic-ratelimit-unified-5h-utilization")) || 0,
    fiveHourReset: parseInt(h("anthropic-ratelimit-unified-5h-reset"), 10) || 0,
    sevenDayUtil: parseFloat(h("anthropic-ratelimit-unified-7d-utilization")) || 0,
    sevenDayReset: parseInt(h("anthropic-ratelimit-unified-7d-reset"), 10) || 0,
    claim: h("anthropic-ratelimit-unified-representative-claim"),
    plan: inferPlan(requestsLimit),
    requestsLimit,
    lastUpdated: Date.now(),
  };
}

export async function startServer(opts: ServerOptions = {}): Promise<void> {
  const port = opts.port ?? PROXY_PORT;

  // Direct-to-Anthropic (standalone) or via LiteLLM (full mode).
  // Priority: explicit option > LITELLM_URL env var > direct to Anthropic
  const litellmUrl = opts.litellmUrl ?? LITELLM_URL;
  const target = litellmUrl ?? "https://api.anthropic.com";
  const mode = litellmUrl ? "litellm" : "standalone";

  const accountsPath = opts.accountsPath;

  if (!accountsFileExists(accountsPath)) {
    console.error(chalk.red("\n✗ accounts.json not found."));
    console.error(chalk.yellow("  Run: cc-router setup\n"));
    process.exit(1);
  }

  migrateLegacyAccountProviders(accountsPath);
  const accounts = accountsPath ? readAccountsFromPath(accountsPath) : loadAccounts();
  const openAIAccounts = loadOpenAIAccounts(accountsPath);
  if (accounts.length === 0 && openAIAccounts.length === 0) {
    console.error(chalk.red("\n✗ No accounts found in accounts.json."));
    console.error(chalk.yellow("  Run: cc-router setup\n"));
    process.exit(1);
  }

  const pool = new TokenPool(accounts);
  const pickOpenAIAccount = createOpenAIAccountPicker(openAIAccounts);
  const initialConfig = readConfig();
  const modelRouting = initialConfig.modelRouting ?? {};

  // Log when the pool falls back to a capped account — makes the cap bypass
  // visible in the dashboard's "RECENT ACTIVITY" instead of being silent.
  pool.onCapBypass = (a) => {
    const msg = `all accounts capped — routing to ${a.id} (5h: ${Math.round(a.rateLimits.fiveHourUtil * 100)}%, 7d: ${Math.round(a.rateLimits.sevenDayUtil * 100)}%)`;
    logError(a.id, 0, msg);
    stats.addLog({ ts: Date.now(), accountId: a.id, model: "-", type: "error", details: msg });
  };

  // Surface rate-limit recovery in the dashboard so users see the account
  // rejoin the rotation instead of wondering why it stayed red.
  pool.onCooldownExpired = (a) => {
    const msg = `${a.id} cooldown expired — rate limit cleared`;
    stats.addLog({ ts: Date.now(), accountId: a.id, model: "-", type: "route", details: msg });
  };

  startRefreshLoop(accounts);
  startOpenAIRefreshLoop(openAIAccounts, saveOpenAIAccounts);

  const app = express();
  const proxyRequestTimeoutMs = getProxyRequestTimeoutMs();

  // ─── Proxy auth middleware ─────────────────────────────────────────────────
  // If a proxySecret is configured, all requests must present it as EITHER
  //   "Authorization: Bearer <secret>" (Claude Code CLI, HTTP clients)
  //   OR "x-api-key: <secret>" (Claude Desktop via mitmproxy, Anthropic SDK)
  // The /cc-router/health endpoint is always exempt so monitoring and PM2
  // healthchecks keep working.
  const { proxySecret } = initialConfig;
  // If the keys database already existed, keys may be issued: a store that
  // fails to open must not silently turn the proxy into an open relay.
  const keysStoreExisted = existsSync(DB_PATH);
  const keys = createKeysSubsystem({
    dbPath: DB_PATH,
    legacySecret: proxySecret,
    onError: (err) => logError("keys", 0, err.message),
  });
  if (keys.degraded) {
    console.warn(chalk.yellow(`⚠ ${keys.degradedReason} — running without key quotas`));
    if (keysStoreExisted) {
      console.warn(chalk.red("⚠ Existing API key store could not be opened — refusing non-admin requests (503)"));
    }
  }
  app.use(createKeyAuthMiddleware({
    registry: keys.registry,
    legacySecret: proxySecret,
    failClosed: keys.degraded && keysStoreExisted,
  }));

  // ─── Health endpoint (cc-router internal, NOT proxied) ────────────────────
  app.get("/cc-router/health", (_req, res) => {
    // Sweep expired cooldowns on each poll so the dashboard reflects recovery
    // even during idle periods when no /v1 request would trigger getNext().
    pool.sweepExpiredCooldowns();
    const accountViews = createHealthAccountViews(pool.getAll(), openAIAccounts);
    res.json({
      status: accountViews.some(a => a.healthy) ? "ok" : "degraded",
      mode,
      target,
      operational: createOperationalStatus({
        mode,
        target,
        authRequired: Boolean(proxySecret) || Boolean(keys.registry?.hasKeys()) || (keys.degraded && keysStoreExisted),
        accounts: accountViews,
        modelRouting,
      }),
      uptime: stats.getUptimeSeconds(),
      totalRequests: stats.totalRequests,
      totalErrors: stats.totalErrors,
      totalRefreshes: stats.totalRefreshes,
      totalCacheReadTokens: stats.totalCacheReadTokens,
      totalCacheCreationTokens: stats.totalCacheCreationTokens,
      totalInputTokens: stats.totalInputTokens,
      totalOutputTokens: stats.totalOutputTokens,
      accounts: accountViews,
      recentLogs: stats.getRecentLogs(50),
    });
  });

  // ─── Account management endpoints (authenticated) ─────────────────────────
  // These are mounted BEFORE the /v1/* proxy middleware so they don't get
  // forwarded to Anthropic. express.json() is scoped to this sub-router so
  // the SSE streaming on /v1/* is never touched (see comment at /v1 handler).
  const accountsRouter = express.Router();
  accountsRouter.use(express.json({ limit: "32kb" }));

  // Shape returned to clients — NEVER includes access/refresh tokens.
  accountsRouter.get("/", (_req, res) => {
    res.json({ accounts: createHealthAccountViews(pool.getAll(), openAIAccounts) });
  });

  accountsRouter.patch("/providers/:provider", (req, res) => {
    const providerParam = req.params.provider;
    if (providerParam !== "anthropic_subscription" && providerParam !== "openai_subscription") {
      res.status(400).json({ error: "provider must be anthropic_subscription or openai_subscription" });
      return;
    }

    const body = (req.body ?? {}) as { enabled?: unknown };
    if (typeof body.enabled !== "boolean") {
      res.status(400).json({ error: "enabled must be boolean" });
      return;
    }

    const provider = providerParam;
    const snapshots = {
      anthropic: pool.getAll().map(a => ({ id: a.id, enabled: a.enabled })),
      openai: openAIAccounts.map(a => ({ id: a.id, enabled: a.enabled })),
    };

    const applyRuntime = (enabled: boolean) => {
      if (provider === "anthropic_subscription") {
        for (const account of pool.getAll()) {
          pool.updateAccount(account.id, { enabled });
        }
      } else {
        for (const account of openAIAccounts) {
          account.enabled = enabled;
        }
      }
    };

    const rollback = () => {
      for (const snapshot of snapshots.anthropic) {
        pool.updateAccount(snapshot.id, { enabled: snapshot.enabled });
      }
      for (const snapshot of snapshots.openai) {
        const account = openAIAccounts.find(a => a.id === snapshot.id);
        if (account) account.enabled = snapshot.enabled;
      }
    };

    applyRuntime(body.enabled);
    try {
      const changed = setProviderAccountsEnabled(provider, body.enabled, accountsPath);
      res.json({ provider, enabled: body.enabled, changed });
    } catch (err) {
      rollback();
      const message = err instanceof Error ? err.message : String(err);
      logError("accounts", 0, `Failed to persist provider state: ${message}`);
      res.status(500).json({ error: `Failed to persist accounts.json: ${message}` });
    }
  });

  /**
   * Persist the pool to disk, returning a structured result instead of
   * throwing. Callers hold a rollback closure for in-memory state in case
   * the disk write fails — so a ENOSPC / EACCES doesn't leave the server
   * silently out of sync with accounts.json.
   */
  const tryPersist = (rollback: () => void): { ok: true } | { ok: false; message: string } => {
    try {
      saveAccounts(pool.getAll());
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try { rollback(); } catch { /* best effort */ }
      logError("accounts", 0, `Failed to persist accounts.json: ${message}`);
      return { ok: false, message };
    }
  };

  accountsRouter.patch("/:id", (req, res) => {
    const { id } = req.params;
    const body = (req.body ?? {}) as {
      enabled?: unknown;
      sessionLimitPercent?: unknown;
      weeklyLimitPercent?: unknown;
    };

    const patch: { enabled?: boolean; sessionLimitPercent?: number; weeklyLimitPercent?: number } = {};
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") {
        res.status(400).json({ error: "enabled must be boolean" });
        return;
      }
      patch.enabled = body.enabled;
    }
    for (const key of ["sessionLimitPercent", "weeklyLimitPercent"] as const) {
      const v = body[key];
      if (v === undefined) continue;
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100) {
        res.status(400).json({ error: `${key} must be a number between 0 and 100` });
        return;
      }
      patch[key] = v;
    }

    // Snapshot the previous values so we can roll back on persistence failure
    const existing = pool.findById(id);
    if (!existing) {
      res.status(404).json({ error: `Account "${id}" not found` });
      return;
    }
    const prev = {
      enabled: existing.enabled,
      sessionLimitPercent: existing.sessionLimitPercent,
      weeklyLimitPercent: existing.weeklyLimitPercent,
    };

    const updated = pool.updateAccount(id, patch);
    if (!updated) {
      res.status(404).json({ error: `Account "${id}" not found` });
      return;
    }

    const result = tryPersist(() => {
      pool.updateAccount(id, prev);
    });
    if (!result.ok) {
      res.status(500).json({ error: `Failed to persist accounts.json: ${result.message}` });
      return;
    }
    res.json({ account: publicAnthropicAccountView(updated) });
  });

  accountsRouter.post("/", (req, res) => {
    const body = (req.body ?? {}) as Partial<AccountRecord>;
    const required: (keyof AccountRecord)[] = ["id", "accessToken", "refreshToken", "expiresAt"];
    for (const k of required) {
      if (body[k] === undefined || body[k] === null || body[k] === "") {
        res.status(400).json({ error: `Missing required field: ${k}` });
        return;
      }
    }
    if (typeof body.id !== "string" || typeof body.accessToken !== "string" ||
        typeof body.refreshToken !== "string" || typeof body.expiresAt !== "number") {
      res.status(400).json({ error: "Invalid field types on account record" });
      return;
    }
    if (pool.findById(body.id)) {
      res.status(409).json({ error: `Account "${body.id}" already exists` });
      return;
    }

    const record: AccountRecord = {
      id: body.id,
      accessToken: body.accessToken,
      refreshToken: body.refreshToken,
      expiresAt: body.expiresAt,
      scopes: Array.isArray(body.scopes) ? body.scopes : ["user:inference", "user:profile"],
      enabled: body.enabled,
      sessionLimitPercent: body.sessionLimitPercent,
      weeklyLimitPercent: body.weeklyLimitPercent,
    };

    let added;
    try {
      added = pool.addAccount(record);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }

    const result = tryPersist(() => {
      pool.removeAccount(record.id);
    });
    if (!result.ok) {
      res.status(500).json({ error: `Failed to persist accounts.json: ${result.message}` });
      return;
    }
    res.status(201).json({ account: publicAnthropicAccountView(added) });
  });

  accountsRouter.delete("/:id", (req, res) => {
    const { id } = req.params;
    // Refuse to remove the last account — downstream /v1/* would have no
    // token to route with and the pool would throw EmptyPoolError on the
    // next request. Users who want an empty pool should `cc-router stop`.
    if (pool.getAll().length <= 1) {
      res.status(409).json({ error: "Cannot remove the last account — at least one must remain" });
      return;
    }
    const existing = pool.findById(id);
    if (!existing) {
      res.status(404).json({ error: `Account "${id}" not found` });
      return;
    }
    // Snapshot for rollback. serialize() gives us a persistable AccountRecord.
    const snapshot = serialize([existing])[0];
    const removed = pool.removeAccount(id);
    if (!removed) {
      res.status(404).json({ error: `Account "${id}" not found` });
      return;
    }

    const result = tryPersist(() => {
      pool.addAccount(snapshot);
    });
    if (!result.ok) {
      res.status(500).json({ error: `Failed to persist accounts.json: ${result.message}` });
      return;
    }
    res.json({ ok: true, id });
  });

  app.use("/cc-router/accounts", accountsRouter);

  mountModelsRoute(app, {
    getAnthropicAccounts: () => pool.getAll(),
    getOpenAIAccounts: () => openAIAccounts,
    getModelRouting: () => modelRouting,
    setModelRouting: async (next) => {
      Object.keys(modelRouting).forEach(key => {
        delete modelRouting[key as keyof typeof modelRouting];
      });
      Object.assign(modelRouting, next);
      writeConfig({ ...readConfig(), modelRouting: next });
    },
    prepareOpenAIAccount: (account) => prepareOpenAIAccountForRequest(account, openAIAccounts, saveOpenAIAccounts),
  });

  const recordOpenAIUsage = (
    req: Request,
    details: { accountId: string; model: string; statusCode: number; usage: { inputTokens: number; outputTokens: number } },
  ): void => {
    const ts = Date.now();
    const keyId = req._ccKeyId ?? null;
    const tokens = details.usage.inputTokens + details.usage.outputTokens;
    if (keyId && keys.registry) keys.registry.recordUsage(keyId, ts, tokens);
    keys.writer?.enqueue({
      ts,
      keyId,
      accountId: details.accountId,
      model: details.model,
      inputTokens: details.usage.inputTokens,
      outputTokens: details.usage.outputTokens,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      statusCode: details.statusCode,
      durationMs: req._startTime ? ts - req._startTime : 0,
      path: req.path,
      source: req.headers["x-claude-code-session-id"] ? "cli" : "api",
      error: details.statusCode >= 400 ? `OpenAI upstream returned ${details.statusCode}` : null,
    });
  };

  mountChatCompletionsRoute(app, {
    getAnthropicAccount: () => {
      try { return pool.getNext(); } catch { return null; }
    },
    getOpenAIAccount: pickOpenAIAccount,
    prepareAnthropicAccount: async (account) => {
      if (!needsRefresh(account)) return true;
      const ready = await refreshAccountToken(account);
      if (ready) saveAccounts(pool.getAll());
      return ready;
    },
    prepareOpenAIAccount: (account) => prepareOpenAIAccountForRequest(account, openAIAccounts, saveOpenAIAccounts),
    modelRouting,
    onUsage: recordOpenAIUsage,
  });

  mountResponsesRoutes(app, {
    getOpenAIAccount: pickOpenAIAccount,
    prepareOpenAIAccount: (account) => prepareOpenAIAccountForRequest(account, openAIAccounts, saveOpenAIAccounts),
    modelRouting,
    onUsage: recordOpenAIUsage,
  });

  mountImagesRoute(app, {
    getOpenAIAccount: pickOpenAIAccount,
    prepareOpenAIAccount: (account) => prepareOpenAIAccountForRequest(account, openAIAccounts, saveOpenAIAccounts),
    modelRouting,
    onUsage: recordOpenAIUsage,
  });

  mountMessagesCrossProviderRoute(app, {
    getOpenAIAccount: pickOpenAIAccount,
    prepareOpenAIAccount: (account) => prepareOpenAIAccountForRequest(account, openAIAccounts, saveOpenAIAccounts),
    modelRouting,
    onUsage: recordOpenAIUsage,
  });

  // ─── Proxy middleware ──────────────────────────────────────────────────────
  // IMPORTANT: selfHandleResponse must be false (default) for SSE streaming to
  // work transparently. Setting it to true breaks streaming.
  const proxy = createProxyMiddleware<Request, ServerResponse>({
    target,
    changeOrigin: true,
    // Express strips the /v1 mount prefix from req.url before passing it to middleware.
    // pathRewrite restores it so the proxy forwards /v1/messages, not /messages.
    pathRewrite: (path) => `/v1${path}`,
    // Long timeouts — Claude Code requests can be >5min (thinking, agents)
    proxyTimeout: proxyRequestTimeoutMs,
    timeout: proxyRequestTimeoutMs,
    on: {
      proxyReq: (proxyReq, req) => {
        const account = (req as Request)._ccAccount;
        if (!account) return;

        // Replace the placeholder/proxy auth token with the real OAuth token.
        // Claude Code sends ANTHROPIC_AUTH_TOKEN as "Authorization: Bearer proxy-managed".
        // We replace it with the real OAuth token for this account.
        proxyReq.setHeader("authorization", `Bearer ${account.tokens.accessToken}`);

        // Remove x-api-key if present — OAuth authentication uses Authorization Bearer,
        // not x-api-key. Having both set can cause conflicts at Anthropic's side.
        proxyReq.removeHeader("x-api-key");

        // CRITICAL: api.anthropic.com requires the "oauth-2025-04-20" beta flag to
        // accept OAuth tokens (sk-ant-oat01-*). Without it the request is rejected
        // with "OAuth authentication is currently not supported."
        // APPEND — do NOT replace — so existing betas (tools, computer-use, etc.) are preserved.
        const existingBeta = proxyReq.getHeader("anthropic-beta");
        const betas = existingBeta
          ? String(existingBeta).split(",").map(b => b.trim()).filter(Boolean)
          : [];
        if (!betas.includes("oauth-2025-04-20")) {
          betas.push("oauth-2025-04-20");
          proxyReq.setHeader("anthropic-beta", betas.join(","));
        }

        // All other headers are forwarded automatically by http-proxy-middleware:
        //   anthropic-version         — required by Anthropic API
        //   X-Claude-Code-Session-Id  — session aggregation header sent by Claude Code
        //   content-type              — always application/json
        if ((req as Request)._ccRawBody) {
          proxyReq.setHeader("content-length", Buffer.byteLength((req as Request)._ccRawBody!));
          proxyReq.write((req as Request)._ccRawBody);
        }
      },

      proxyRes: (proxyRes, req) => {
        const account = (req as Request)._ccAccount;
        if (!account) return;

        const status = proxyRes.statusCode ?? 0;
        const durationMs = (req as Request)._startTime
          ? Date.now() - (req as Request)._startTime!
          : undefined;

        // Complete the pending log entry with response info
        const pendingLog = (req as Request)._pendingLog ?? {
          ts: Date.now(),
          accountId: account.id,
          model: "-",
          type: "route" as const,
        };
        pendingLog.statusCode = status;
        if (durationMs !== undefined) pendingLog.durationMs = durationMs;

        if (status === 401) {
          // Token invalid or expired mid-request.
          // Forward the 401 to the client (Claude Code will retry on 401).
          // Schedule a background refresh so the next request succeeds.
          stats.totalErrors++;
          account.errorCount++;
          pendingLog.type = "error";
          pendingLog.details = "token invalid";
          logError(account.id, 401, "Token invalid — scheduling background refresh");

          refreshAccountToken(account).then(ok => {
            if (ok) saveAccounts(pool.getAll());
          }).catch(console.error);
        } else if (status === 429) {
          // Rate limited — put account on cooldown for Retry-After seconds.
          stats.totalErrors++;
          account.errorCount++;
          const retryAfter = Number(proxyRes.headers["retry-after"] ?? 60);
          pendingLog.type = "error";
          pendingLog.details = `rate limited — cooldown ${retryAfter}s`;
          logError(account.id, 429, `Rate limited — cooldown ${retryAfter}s`);

          account.busy = true;
          setTimeout(() => { account.busy = false; }, retryAfter * 1_000);
        } else if (status === 529) {
          // Anthropic service overloaded — short cooldown on this account.
          stats.totalErrors++;
          account.errorCount++;
          pendingLog.type = "error";
          pendingLog.details = "service overloaded — cooldown 30s";
          logError(account.id, 529, "Service overloaded — cooldown 30s");

          account.busy = true;
          setTimeout(() => { account.busy = false; }, 30_000);
        }

        // ── Capture rate limit utilization from response headers ────────────
        const rl = extractRateLimits(proxyRes.headers as Record<string, string | string[] | undefined>);
        if (rl) account.rateLimits = rl;

        const entry = pendingLog as LogEntry;
        stats.addLog(entry);

        // ── Capture token usage from Anthropic response body ─────────────────
        // SSE streams carry usage across two events:
        //   message_start  → input_tokens, cache_read/creation_input_tokens
        //   message_delta   → output_tokens
        // Non-streaming JSON carries all fields in a single usage object.
        // We use incremental line parsing (not buffering) so we can capture
        // both events without holding the full stream in memory.
        const contentType = String(proxyRes.headers["content-type"] ?? "");
        const encoding = String(proxyRes.headers["content-encoding"] ?? "");
        const isCompressed = /gzip|br|deflate/.test(encoding);

        if (!isCompressed && (contentType.includes("text/event-stream") || contentType.includes("application/json"))) {
          const isSSE = contentType.includes("text/event-stream");

          if (isSSE) {
            let lineBuf = "";
            let gotInput = false;
            let gotOutput = false;

            proxyRes.on("data", (chunk: Buffer) => {
              if (gotInput && gotOutput) return;
              lineBuf += chunk.toString("utf8");
              const lines = lineBuf.split("\n");
              lineBuf = lines.pop() ?? ""; // keep incomplete last line

              for (const line of lines) {
                if (!line.startsWith("data: ")) continue;
                try {
                  const evt = JSON.parse(line.slice(6)) as {
                    type?: string;
                    message?: { usage?: Record<string, number> };
                    usage?: Record<string, number>;
                  };
                  if (!gotInput && evt.type === "message_start" && evt.message?.usage) {
                    applyInputUsage(entry, evt.message.usage);
                    gotInput = true;
                  }
                  if (!gotOutput && evt.type === "message_delta" && evt.usage) {
                    applyOutputUsage(entry, evt.usage);
                    gotOutput = true;
                  }
                } catch { /* partial JSON across chunk boundary — next chunk will complete it */ }
              }
            });
          } else {
            // Non-streaming JSON: buffer full body then parse once
            let buf = "";
            proxyRes.on("data", (chunk: Buffer) => { buf += chunk.toString("utf8"); });
            proxyRes.on("end", () => {
              try {
                const body = JSON.parse(buf) as { usage?: Record<string, number> };
                if (body.usage) {
                  applyInputUsage(entry, body.usage);
                  applyOutputUsage(entry, body.usage);
                }
              } catch { /* ignore */ }
            });
          }
        }

        // Registered after the JSON parser's end listener so usage counters are
        // complete before accounting. SSE counters are populated on data events.
        proxyRes.on("end", () => {
          const keyId = (req as Request)._ccKeyId ?? null;
          const inputTokens = entry.inputTokens ?? 0;
          const outputTokens = entry.outputTokens ?? 0;
          const cacheReadTokens = entry.cacheReadTokens ?? 0;
          const cacheCreationTokens = entry.cacheCreationTokens ?? 0;
          const tokens = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens;
          if (keyId && keys.registry) keys.registry.recordUsage(keyId, entry.ts, tokens);
          keys.writer?.enqueue({
            ts: entry.ts,
            keyId,
            accountId: entry.accountId,
            model: entry.model,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheCreationTokens,
            statusCode: entry.statusCode ?? 0,
            durationMs: entry.durationMs ?? 0,
            path: entry.path ?? "",
            source: entry.source ?? "",
            error: entry.type === "error" ? (entry.details ?? null) : null,
          });
        });
      },

      error: (err: Error, _req: IncomingMessage, res: ServerResponse | Socket) => {
        stats.totalErrors++;
        logError("proxy", 0, err.message);

        // Complete the pending log entry for connection-level errors
        const pendingLog = (_req as Request)._pendingLog;
        if (pendingLog) {
          pendingLog.type = "error";
          pendingLog.statusCode = 0;
          pendingLog.details = err.message;
          if ((_req as Request)._startTime) {
            pendingLog.durationMs = Date.now() - (_req as Request)._startTime!;
          }
          stats.addLog(pendingLog as LogEntry);
        }

        // res may be a Socket (WebSocket upgrade) — only respond on HTTP ServerResponse
        if (res instanceof ServerResponse && !res.headersSent) {
          // Match Anthropic's error response format so Claude Code handles it gracefully
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            type: "error",
            error: { type: "proxy_error", message: err.message },
          }));
        }
      },
    },
  });

  // ─── /v1/* — select account, refresh if needed, then proxy ───────────────
  // CRITICAL: Do NOT use express.json() here — it consumes the body stream
  // and breaks SSE streaming passthrough.
  app.use("/v1", async (req, res, next) => {
    let account: Account;
    try {
      account = pool.getNext();
    } catch (err) {
      if (err instanceof EmptyPoolError) {
        stats.totalErrors++;
        logError("proxy", 503, err.message);
        res.status(503).json({
          type: "error",
          error: { type: "no_accounts", message: err.message },
        });
        return;
      }
      throw err;
    }

    // Synchronous refresh if token expires within the buffer window
    if (needsRefresh(account)) {
      const ok = await refreshAccountToken(account);
      if (ok) saveAccounts(pool.getAll());
      if (!ok) {
        stats.totalErrors++;
        logError(account.id, 401, "Token refresh failed");
        res.status(401).json({
          type: "error",
          error: {
            type: "authentication_error",
            message: "Anthropic subscription token refresh failed",
          },
        });
        return;
      }
    }

    req._ccAccount = account;
    req._startTime = Date.now();
    const source = req.headers["x-claude-code-session-id"]
      ? "cli" as const
      : req.headers["x-api-key"]
      ? "desktop" as const
      : "api" as const;

    req._pendingLog = {
      ts: Date.now(),
      accountId: account.id,
      model: "-",
      type: "route",
      method: req.method,
      path: req.path,
      source,
    };
    stats.totalRequests++;

    logRoute(
      account.id,
      account.requestCount,
      Math.round((account.tokens.expiresAt - Date.now()) / 60_000),
    );

    next();
  }, proxy);

  // ─── Catch-all — forward everything else (LiteLLM UI, /v1/models, etc.) ──
  app.use("/", createProxyMiddleware<Request, ServerResponse>({
    target,
    changeOrigin: true,
  }));

  // ─── Graceful shutdown ────────────────────────────────────────────────────
  const shutdown = () => {
    console.log(chalk.yellow("\nShutting down — saving tokens..."));
    keys.shutdown();
    saveAccounts(pool.getAll());
    if (process.env["CC_ROUTER_DAEMON"] === "1") {
      removePid();
    }
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // ─── Auto-update (opt-in via config or CC_ROUTER_AUTO_UPDATE=1) ───────────
  // Auto-update enabled by default — users can disable via config or env var
  const cfg = readConfig();
  const autoUpdate = cfg.autoUpdate !== false && process.env["CC_ROUTER_NO_AUTO_UPDATE"] !== "1";
  if (autoUpdate) {
    const AUTO_UPDATE_INTERVAL = 6 * 60 * 60 * 1000; // 6 hours
    const runAutoUpdate = async () => {
      try {
        const check = await checkForUpdate();
        if (!check.updateAvailable || check.diff === "major") return;
        console.log(chalk.cyan(`[auto-update] v${check.current} → v${check.latest} (${check.diff})`));
        const ok = await performUpdate(check.latest);
        if (ok) {
          console.log(chalk.green("[auto-update] Restarting with new version..."));
          saveAccounts(pool.getAll());
          restartSelf();
        }
      } catch (err) {
        console.error(chalk.gray(`[auto-update] Check failed: ${(err as Error).message}`));
      }
    };
    // First check 60s after startup, then every 6h
    setTimeout(runAutoUpdate, 60_000).unref();
    setInterval(runAutoUpdate, AUTO_UPDATE_INTERVAL).unref();
  }

  // ─── Start ────────────────────────────────────────────────────────────────
  // HOST env var lets teams bind to 0.0.0.0 for LAN/VPS shared access.
  // Defaults to 127.0.0.1 (localhost-only) for single-user safety.
  const host = process.env["HOST"] ?? "127.0.0.1";
  app.listen(port, host, () => {
    // Write PID for daemon/service process management
    if (process.env["CC_ROUTER_DAEMON"] === "1") {
      writePid(process.pid);
    }

    const totalAccountCount = accounts.length + openAIAccounts.length;
    logStartup(port, host, mode, target, {
      anthropic: accounts.length,
      openai: openAIAccounts.length,
    });
    if (autoUpdate) console.log(chalk.gray("  Auto-update: enabled (patch/minor)"));

    // Anonymous telemetry — fire-and-forget, never blocks proxy startup.
    try {
      const telemetryState = loadTelemetryState();
      // First-run detection: if the install is brand new, emit app_started too
      const firstRunAge = Date.now() - new Date(telemetryState.firstRunAt).getTime();
      if (firstRunAge < 5 * 60 * 1000) {
        void trackEvent("app_started", { first_run: true });
      }
      void trackEvent("proxy_started", {
        account_count: totalAccountCount,
        mode,
      });
      startHeartbeat(totalAccountCount);
    } catch {
      // never let telemetry break the proxy
    }
  });
}
