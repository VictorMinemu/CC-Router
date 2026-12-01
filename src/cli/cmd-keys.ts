import chalk from "chalk";
import type { Command } from "commander";
import { readConfig } from "../config/manager.js";
import { DB_PATH } from "../config/paths.js";
import { DEFAULT_RELOAD_INTERVAL_MS } from "../keys/bootstrap.js";
import { findKeyByRef } from "../keys/key-ref.js";
import { formatKeyDisplay, generateKeySecret } from "../keys/key-secret.js";
import { closeDatabase, openDatabase, runMigrations } from "../storage/db.js";
import { KeysRepo, type ApiKeyRow } from "../storage/keys-repo.js";

const APPLY_NOTICE = `  A running proxy applies this within ${DEFAULT_RELOAD_INTERVAL_MS / 1000}s — no restart needed.\n`;

type LimitOptions = Record<string, string | undefined>;

function withRepo<T>(fn: (repo: KeysRepo) => T): T {
  const db = openDatabase(DB_PATH);
  runMigrations(db);
  try {
    return fn(new KeysRepo(db));
  } finally {
    closeDatabase(db);
  }
}

function fail(message: string): never {
  console.error(chalk.red(`\n✗ ${message}\n`));
  process.exit(1);
}

function parseLimit(value: string | undefined): number | null {
  if (value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) fail(`Invalid limit: ${value}`);
  return Math.floor(n);
}

function limitsPatch(o: LimitOptions): Partial<Pick<ApiKeyRow, "limit5h" | "limit7d" | "limitMonth">> {
  const patch: Partial<Pick<ApiKeyRow, "limit5h" | "limit7d" | "limitMonth">> = {};
  if (o["limit5h"] !== undefined) patch.limit5h = parseLimit(o["limit5h"]);
  if (o["limit7d"] !== undefined) patch.limit7d = parseLimit(o["limit7d"]);
  if (o["limitMonth"] !== undefined) patch.limitMonth = parseLimit(o["limitMonth"]);
  return patch;
}

function resolveKey(repo: KeysRepo, ref: string): ApiKeyRow {
  const result = findKeyByRef(repo.listAll(), ref);
  if (result.kind === "found") return result.key;
  if (result.kind === "ambiguous") {
    const options = result.matches.map(k => `${k.id} (${k.name})`).join(", ");
    fail(`"${ref}" matches several keys: ${options}. Use more of the id.`);
  }
  fail(`No key matches "${ref}". Run: cc-router keys list`);
}

function describeQuota(k: ApiKeyRow): string {
  const parts = [
    k.limit5h !== null ? `5h:${k.limit5h}` : null,
    k.limit7d !== null ? `7d:${k.limit7d}` : null,
    k.limitMonth !== null ? `30d:${k.limitMonth}` : null,
  ].filter(Boolean);
  return parts.join(" ") || "unlimited";
}

function describeState(k: ApiKeyRow): string {
  if (k.revokedAt) return chalk.red("revoked");
  return k.enabled ? chalk.green("active") : chalk.yellow("disabled");
}

function listKeys(): void {
  withRepo(repo => {
    const rows = repo.listAll();
    if (!rows.length) {
      console.log(chalk.yellow("\nNo keys yet. Create one with: cc-router keys create <name>\n"));
      return;
    }
    console.log("");
    for (const k of rows) {
      const lastUsed = k.lastUsedAt ? new Date(k.lastUsedAt).toISOString() : "never";
      console.log(
        `  ${chalk.gray(k.id)}  ${chalk.cyan(formatKeyDisplay(k.keyPrefix, k.keyLast4).padEnd(16))} ` +
        `${k.name.padEnd(20)} ${chalk.gray(k.owner.padEnd(14))} ${describeState(k)}  ` +
        `${chalk.gray(describeQuota(k))}  ${chalk.gray(`last used: ${lastUsed}`)}`,
      );
    }
    console.log(chalk.gray("\n  revoke/limit accept the id, a unique id prefix, or the key name.\n"));
  });
}

function createKey(name: string, o: LimitOptions): void {
  withRepo(repo => {
    const secret = generateKeySecret();
    const limits = limitsPatch(o);
    const row = repo.create({ name, owner: o["owner"] ?? "", ...limits }, secret, Date.now());
    console.log(chalk.green(`\n✓ Key "${row.name}" created (id ${row.id}).\n`));
    console.log(`  ${chalk.bold(secret.secret)}\n`);
    console.log(chalk.yellow("  This is the only time the key is shown. Store it now."));
    console.log(chalk.gray(APPLY_NOTICE));
    if (!readConfig().proxySecret) {
      console.log(chalk.yellow(
        "  ⚠ No admin secret (proxySecret) is configured. Now that keys exist, every request needs a key,\n"
        + "    and admin endpoints such as the dashboard need the admin secret. Set one with: cc-router configure\n",
      ));
    }
  });
}

function revokeKey(ref: string): void {
  withRepo(repo => {
    const key = resolveKey(repo, ref);
    repo.revoke(key.id, Date.now());
    console.log(chalk.green(`\n✓ Key "${key.name}" (${key.id}) revoked.`));
    console.log(chalk.gray(APPLY_NOTICE));
  });
}

function limitKey(ref: string, o: LimitOptions): void {
  withRepo(repo => {
    const key = resolveKey(repo, ref);
    const patch = limitsPatch(o);
    if (Object.keys(patch).length === 0) fail("Pass at least one of --limit-5h, --limit-7d, --limit-month");
    repo.update(key.id, patch);
    console.log(chalk.green(`\n✓ Quotas updated for "${key.name}" (${key.id}).`));
    console.log(chalk.gray(APPLY_NOTICE));
  });
}

export function registerKeys(program: Command): void {
  const keys = program.command("keys").description("Manage API keys and their token quotas");

  keys.command("list").description("List every API key").action(listKeys);

  keys.command("create <name>")
    .description("Create an API key")
    .option("--owner <owner>", "Who this key belongs to", "")
    .option("--limit-5h <tokens>")
    .option("--limit-7d <tokens>")
    .option("--limit-month <tokens>")
    .action(createKey);

  keys.command("revoke <key>")
    .description("Revoke an API key permanently (id, id prefix or name)")
    .action(revokeKey);

  keys.command("limit <key>")
    .description("Change quotas (id, id prefix or name)")
    .option("--limit-5h <tokens>")
    .option("--limit-7d <tokens>")
    .option("--limit-month <tokens>")
    .action(limitKey);
}
