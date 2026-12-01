import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createKeysSubsystem, type KeysSubsystem } from "../keys/bootstrap.js";
import { generateKeySecret } from "../keys/key-secret.js";
import { findKeyByRef } from "../keys/key-ref.js";
import { openDatabase, runMigrations } from "../storage/db.js";
import { KeysRepo, type ApiKeyRow } from "../storage/keys-repo.js";
import { UsageRepo } from "../storage/usage-repo.js";

const NOW = Date.UTC(2026, 11, 1, 12, 0);
const dirs: string[] = [];
const subsystems: KeysSubsystem[] = [];

function makeDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "ccr-live-"));
  dirs.push(dir);
  return join(dir, "router.db");
}

/** A second connection, standing in for the `cc-router keys` CLI process. */
function cliRepo(path: string) {
  const db = openDatabase(path);
  runMigrations(db);
  return { repo: new KeysRepo(db), close: () => db.close() };
}

function startProxySubsystem(path: string): KeysSubsystem {
  const sub = createKeysSubsystem({ dbPath: path, reloadIntervalMs: 20 });
  subsystems.push(sub);
  return sub;
}

async function eventually(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise(r => setTimeout(r, 10));
  }
}

afterEach(() => {
  for (const s of subsystems.splice(0)) s.shutdown();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("the running proxy sees CLI key changes without a restart", () => {
  it("rejects a key revoked by another process", async () => {
    const path = makeDbPath();
    const cli = cliRepo(path);
    const secret = generateKeySecret();
    const row = cli.repo.create({ name: "svc", owner: "" }, secret, NOW);
    const sub = startProxySubsystem(path);
    expect(sub.registry!.resolve(secret.secret)).toMatchObject({ kind: "ok" });

    cli.repo.revoke(row.id, NOW);
    cli.close();

    await eventually(() => sub.registry!.resolve(secret.secret).kind === "rejected");
  });

  it("accepts a key created after the proxy started", async () => {
    const path = makeDbPath();
    const sub = startProxySubsystem(path);
    const cli = cliRepo(path);
    const secret = generateKeySecret();
    cli.repo.create({ name: "late", owner: "" }, secret, NOW);
    cli.close();

    await eventually(() => sub.registry!.resolve(secret.secret).kind === "ok");
  });

  it("applies new limits set by the CLI", async () => {
    const path = makeDbPath();
    const cli = cliRepo(path);
    const row = cli.repo.create({ name: "svc", owner: "" }, generateKeySecret(), NOW);
    const sub = startProxySubsystem(path);
    sub.registry!.recordUsage(row.id, NOW, 500);
    expect(sub.registry!.quotaFor(row.id, NOW).allowed).toBe(true);

    cli.repo.update(row.id, { limit5h: 100 });
    cli.close();

    await eventually(() => sub.registry!.quotaFor(row.id, NOW).allowed === false);
  });
});

describe("last used timestamp", () => {
  it("is updated when usage batches are written", () => {
    const db = openDatabase(":memory:");
    runMigrations(db);
    const keys = new KeysRepo(db);
    const row = keys.create({ name: "svc", owner: "" }, generateKeySecret(), NOW);
    const event = {
      keyId: row.id, accountId: "a", model: "m", inputTokens: 1, outputTokens: 1,
      cacheReadTokens: 0, cacheCreationTokens: 0, statusCode: 200, durationMs: 1, path: "/v1/messages", source: "api",
    };
    new UsageRepo(db).insertBatch([{ ...event, ts: NOW + 5 }, { ...event, ts: NOW + 9 }]);
    expect(keys.findById(row.id)!.lastUsedAt).toBe(NOW + 9);
  });
});

describe("findKeyByRef", () => {
  const rows = [
    { id: "3f2a9c10-0000-4000-8000-000000000001", name: "alpha" },
    { id: "3f2b1111-0000-4000-8000-000000000002", name: "beta" },
  ] as ApiKeyRow[];

  it("finds a key by full id", () => {
    expect(findKeyByRef(rows, rows[1].id)).toEqual({ kind: "found", key: rows[1] });
  });

  it("finds a key by a unique id prefix", () => {
    expect(findKeyByRef(rows, "3f2a")).toEqual({ kind: "found", key: rows[0] });
  });

  it("finds a key by its unique name", () => {
    expect(findKeyByRef(rows, "beta")).toEqual({ kind: "found", key: rows[1] });
  });

  it("reports an ambiguous prefix instead of guessing", () => {
    expect(findKeyByRef(rows, "3f2")).toMatchObject({ kind: "ambiguous" });
  });

  it("reports a missing key", () => {
    expect(findKeyByRef(rows, "nope")).toEqual({ kind: "missing" });
  });
});
