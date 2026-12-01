import type { Command } from "commander";
import chalk from "chalk";
import { loadAccounts, loadOpenAIAccounts, accountsFileExists, upsertAccountRecord, removeAccountRecordById, serialize } from "../config/manager.js";
import { formatExpiry, redactToken } from "../utils/token-extractor.js";
import { PROXY_PORT } from "../config/paths.js";
import { createOpenAIAccountRecord } from "../providers/openai/account-record.js";
import { loginOpenAIWithDeviceCode } from "../providers/openai/device-oauth.js";
import type { Account } from "../proxy/types.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";

export function registerAccounts(program: Command): void {
  const accounts = program
    .command("accounts")
    .description("Manage Claude Max accounts in the token pool");

  // ── accounts list ────────────────────────────────────────────────────────
  accounts
    .command("list")
    .description("List all configured accounts and their status")
    .option("--json", "Output as JSON")
    .action(async (opts: { json?: boolean }) => {
      // Try to get live stats from the running proxy first
      const liveStats = await fetchLiveStats();

      if (!accountsFileExists()) {
        console.log(chalk.yellow("No accounts configured. Run: cc-router setup"));
        return;
      }

      const stored = loadAccounts();
      const openAIStored = loadOpenAIAccounts();
      if (stored.length === 0 && openAIStored.length === 0) {
        console.log(chalk.yellow("accounts.json is empty. Run: cc-router setup"));
        return;
      }

      if (opts.json) {
        console.log(JSON.stringify(liveStats ?? buildStoredAccountsJson(stored, openAIStored), null, 2));
        return;
      }

      if (liveStats) {
        console.log(chalk.bold(`\n  Accounts (${liveStats.length} loaded by the running proxy)\n`));
        console.log(chalk.green("  ● Proxy is running — showing live stats\n"));
        const loaded = new Set(liveStats.map(s => s.id));
        const pending = [...stored.map(a => a.id), ...openAIStored.map(a => a.id)].filter(id => !loaded.has(id));
        for (const s of liveStats) {
          const provider = s.provider === "openai_subscription"
            ? chalk.cyan("openai".padEnd(9))
            : chalk.gray("claude".padEnd(9));
          const width = 13;
          const status = s.healthy
            ? chalk.green("✓ healthy".padEnd(width))
            : s.needsLogin
            ? chalk.red("✗ needs login".padEnd(width))
            : s.enabled === false
            ? chalk.gray("○ disabled".padEnd(width))
            : chalk.red("✗ unhealthy".padEnd(width));
          const busy = s.busy ? chalk.yellow(" [busy]") : "";
          // An expired access token is routine: it is refreshed on the next request.
          const exp = s.expiresInMs > 0
            ? chalk.yellow(formatMs(s.expiresInMs))
            : s.healthy
            ? chalk.gray("refresh due")
            : chalk.red("EXPIRED");
          console.log(
            `  ${chalk.bold(s.id.padEnd(24))}` +
            `  ${provider}` +
            `  ${status}${busy}` +
            `  requests: ${chalk.cyan(String(s.requestCount).padStart(5))}` +
            `  errors: ${chalk.red(String(s.errorCount).padStart(3))}` +
            `  expires: ${exp}`
          );
          if (s.lastError) console.log(chalk.gray(`      └ ${s.lastError}`));
        }
        if (pending.length > 0) {
          console.log(chalk.yellow(`\n  In accounts.json but not loaded yet: ${pending.join(", ")}`));
          console.log(chalk.gray("  The proxy reloads accounts.json within a few seconds. If this persists, update cc-router and restart it."));
        }
        const missing = liveStats.filter(s => !stored.some(a => a.id === s.id) && !openAIStored.some(a => a.id === s.id));
        if (missing.length > 0) {
          console.log(chalk.yellow(`\n  Loaded but no longer in accounts.json: ${missing.map(s => s.id).join(", ")}`));
          console.log(chalk.gray("  The proxy drops them within a few seconds. If this persists, update cc-router and restart it."));
        }
      } else {
        console.log(chalk.bold(`\n  Accounts (${stored.length + openAIStored.length} configured)\n`));
        console.log(chalk.gray("  (Proxy not running — showing stored configuration)\n"));
        for (const a of stored) {
          const exp = formatExpiry(a.tokens.expiresAt);
          const expColor = a.tokens.expiresAt > Date.now()
            ? chalk.yellow(exp)
            : chalk.red(exp);
          console.log(
            `  ${chalk.bold(a.id.padEnd(24))}` +
            `  ${redactToken(a.tokens.accessToken).padEnd(26)}` +
            `  expires: ${expColor}` +
            `  scopes: ${chalk.gray(a.tokens.scopes.join(" "))}`
          );
        }
        for (const a of openAIStored) {
          const exp = a.expiresAt > Date.now()
            ? chalk.yellow(formatExpiry(a.expiresAt))
            : chalk.red("EXPIRED");
          console.log(
            `  ${chalk.bold(a.id.padEnd(24))}` +
            `  ${chalk.magenta("openai".padEnd(10))}` +
            `  ${redactToken(a.accessToken).padEnd(26)}` +
            `  expires: ${exp}`
          );
        }
      }

      console.log();
    });

  // ── accounts add ─────────────────────────────────────────────────────────
  accounts
    .command("add")
    .description("Add a new Claude Max account interactively")
    .action(async () => {
      await addClaudeAccount({});
    });

  // ── accounts login ───────────────────────────────────────────────────────
  accounts
    .command("login")
    .description("Sign in to a Claude account with a code (works over SSH); --id re-authenticates an existing one")
    .option("--id <id>", "Account ID to create or re-authenticate")
    .action(async (opts: { id?: string }) => {
      if (opts.id !== undefined && !/^[a-zA-Z0-9_-]+$/.test(opts.id)) {
        console.log(chalk.red("✗ --id may only contain letters, numbers, _ and -"));
        process.exit(1);
      }
      await addClaudeAccount({ method: "login", id: opts.id });
    });

  // ── accounts add-openai ──────────────────────────────────────────────────
  accounts
    .command("add-openai")
    .description("Add an OpenAI ChatGPT/Codex subscription account manually")
    .action(async () => {
      const { input, password } = await import("@inquirer/prompts");

      const id = await input({
        message: "OpenAI account ID:",
        default: `openai-account-${loadOpenAIAccounts().length + 1}`,
        validate: (v) => /^[a-zA-Z0-9_-]+$/.test(v) || "Only letters, numbers, _ and - allowed",
      });
      const accessToken = await password({
        message: "OpenAI access token:",
        mask: "*",
        validate: (v) => v.trim().length > 0 || "Access token is required",
      });
      const refreshToken = await password({
        message: "OpenAI refresh token:",
        mask: "*",
        validate: (v) => v.trim().length > 0 || "Refresh token is required",
      });
      const expiresAt = await input({
        message: "Access token expiry (Unix ms):",
        default: String(Date.now() + 60 * 60 * 1000),
        validate: (v) => Number.isFinite(Number(v)) && Number(v) > 0 || "Enter a positive Unix timestamp in milliseconds",
      });
      const scopes = await input({
        message: "Scopes:",
        default: "openid profile email offline_access",
      });

      const record = createOpenAIAccountRecord({
        id,
        accessToken,
        refreshToken,
        expiresAt,
        scopes,
      });
      upsertAccountRecord(record);

      console.log(chalk.green(`\n✓ OpenAI account "${record.id}" saved.\n`));
      console.log(chalk.gray(`  ${LIVE_RELOAD_NOTICE}\n`));
      console.log(chalk.yellow("  Treat this as experimental until the OAuth login wizard lands.\n"));
    });

  // ── accounts login-openai ────────────────────────────────────────────────
  accounts
    .command("login-openai")
    .description("Sign in to an OpenAI ChatGPT/Codex subscription account with device code; --id re-authenticates an existing one")
    .option("--id <id>", "Account ID to create or re-authenticate")
    .action(async (opts: { id?: string }) => {
      const { input } = await import("@inquirer/prompts");
      if (opts.id !== undefined && !/^[a-zA-Z0-9_-]+$/.test(opts.id)) {
        console.log(chalk.red("✗ --id may only contain letters, numbers, _ and -"));
        process.exit(1);
      }
      const accountId = opts.id ?? await input({
        message: "OpenAI account ID:",
        default: `openai-account-${loadOpenAIAccounts().length + 1}`,
        validate: (v) => /^[a-zA-Z0-9_-]+$/.test(v) || "Only letters, numbers, _ and - allowed",
      });

      console.log(chalk.cyan("\nOpenAI Codex device login"));
      console.log(chalk.gray("This will open no local callback server. You will approve the login in your browser.\n"));

      const record = await loginOpenAIWithDeviceCode({
        accountId,
        onDeviceCode: (code) => {
          console.log(chalk.bold("1. Open this URL:"));
          console.log(`   ${chalk.cyan(code.verificationUrl)}`);
          console.log(chalk.bold("2. Enter this code:"));
          console.log(`   ${chalk.cyan(code.userCode)}\n`);
          console.log(chalk.gray("Waiting for authorization..."));
        },
      });

      upsertAccountRecord(record);

      console.log(chalk.green(`\n✓ OpenAI account "${record.id}" saved via device login.\n`));
      console.log(chalk.gray(`  ${LIVE_RELOAD_NOTICE}\n`));
    });

  // ── accounts remove ───────────────────────────────────────────────────────
  accounts
    .command("remove <id>")
    .description("Remove an account by its ID")
    .action(async (id: string) => {
      if (!accountsFileExists()) {
        console.log(chalk.yellow("No accounts configured."));
        return;
      }

      const anthropicAccounts = loadAccounts();
      const openAIAccounts = loadOpenAIAccounts();
      const existingIds = [
        ...anthropicAccounts.map(a => a.id),
        ...openAIAccounts.map(a => a.id),
      ];

      if (!existingIds.includes(id)) {
        console.log(chalk.red(`✗ Account "${id}" not found.`));
        console.log(chalk.gray(`  Available: ${existingIds.join(", ")}`));
        process.exit(1);
      }

      const { confirm } = await import("@inquirer/prompts");
      const sure = await confirm({
        message: `Remove "${id}"? This cannot be undone.`,
        default: false,
      });
      if (!sure) { console.log(chalk.gray("Cancelled.")); return; }

      const removed = removeAccountRecordById(id);
      if (!removed) {
        console.log(chalk.red(`✗ Account "${id}" disappeared before it could be removed.`));
        process.exit(1);
      }

      const remaining = loadAccounts().length + loadOpenAIAccounts().length;
      const providerLabel = removed.provider === "openai_subscription" ? "OpenAI account" : "Account";

      console.log(chalk.green(`✓ Removed ${providerLabel} "${id}". ${remaining} account(s) remaining.`));
      console.log(chalk.gray(`  ${LIVE_RELOAD_NOTICE}`));
      if (remaining === 0) {
        console.log(chalk.yellow("  No accounts left. Run: cc-router setup"));
      }
    });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const LIVE_RELOAD_NOTICE = "A running proxy picks this up within a few seconds — no restart needed.";

async function addClaudeAccount(opts: { method?: import("./cmd-setup.js").ClaudeAccountMethod; id?: string }): Promise<void> {
  const { setupSingleAccount } = await import("./cmd-setup.js");

  const existing = accountsFileExists() ? loadAccounts() : [];
  const account = await setupSingleAccount(existing.length + 1, opts);

  if (!account) {
    console.log(chalk.yellow("\nNo account added.\n"));
    process.exitCode = 1;
    return;
  }

  // Writes only this record: other accounts and any in-flight refresh by the proxy are untouched.
  upsertAccountRecord(serialize([account])[0]);
  const replaced = existing.some(a => a.id === account.id);
  const total = replaced ? existing.length : existing.length + 1;
  console.log(chalk.green(`\n✓ Account "${account.id}" ${replaced ? "re-authenticated" : "added"} (${total} Claude account(s)).\n`));
  console.log(chalk.gray(`  ${LIVE_RELOAD_NOTICE}\n`));
}

export function buildStoredAccountsJson(
  anthropicAccounts: Account[],
  openAIAccounts: OpenAISubscriptionAccount[],
): Array<{
  id: string;
  provider: "anthropic_subscription" | "openai_subscription";
  enabled: boolean;
  expiresAt: number;
  scopes?: string[];
}> {
  return [
    ...anthropicAccounts.map(a => ({
      id: a.id,
      provider: "anthropic_subscription" as const,
      enabled: a.enabled,
      expiresAt: a.tokens.expiresAt,
      scopes: a.tokens.scopes,
    })),
    ...openAIAccounts.map(a => ({
      id: a.id,
      provider: "openai_subscription" as const,
      enabled: a.enabled !== false,
      expiresAt: a.expiresAt,
    })),
  ];
}

async function fetchLiveStats(): Promise<null | Array<{
  id: string; provider?: string; enabled?: boolean; healthy: boolean; busy: boolean;
  requestCount: number; errorCount: number; expiresInMs: number;
  needsLogin?: boolean; lastError?: string;
}>> {
  try {
    const res = await fetch(`http://localhost:${PROXY_PORT}/cc-router/health`, {
      signal: AbortSignal.timeout(1_000),
    });
    if (!res.ok) return null;
    const data = await res.json() as { accounts: unknown[] };
    return data.accounts as typeof fetchLiveStats extends () => Promise<null | Array<infer T>> ? T[] : never;
  } catch {
    return null;
  }
}

function formatMs(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}
