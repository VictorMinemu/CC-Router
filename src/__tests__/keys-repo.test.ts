import { describe, expect, it } from "vitest";
import { generateKeySecret } from "../keys/key-secret.js";
import { openDatabase, runMigrations } from "../storage/db.js";
import { KeysRepo, type ApiKeyRow } from "../storage/keys-repo.js";

const NOW = Date.UTC(2026, 7, 31, 12);
function makeRepo(): KeysRepo { const db = openDatabase(":memory:"); runMigrations(db); return new KeysRepo(db); }
function add(repo: KeysRepo, name = "laptop", limit5h: number | null = null): ApiKeyRow {
  return repo.create({ name, owner: "victor", limit5h }, generateKeySecret(), NOW);
}

describe("KeysRepo.create", () => {
  it("persists the key and returns it", () => { const repo = makeRepo(); const row = add(repo); expect(row.name).toBe("laptop"); expect(row.owner).toBe("victor"); expect(row.enabled).toBe(true); expect(row.createdAt).toBe(NOW); expect(repo.listAll()).toHaveLength(1); });
  it("never stores the plaintext secret", () => { const repo = makeRepo(); const secret = generateKeySecret(); const row = repo.create({ name: "x", owner: "" }, secret, NOW); expect(JSON.stringify(row)).not.toContain(secret.secret); expect(row.keyHash).toBe(secret.hash); });
  it("defaults limits to null, meaning unlimited", () => { const row = add(makeRepo()); expect(row.limit5h).toBeNull(); expect(row.limit7d).toBeNull(); expect(row.limitMonth).toBeNull(); });
  it("assigns a distinct id to every key", () => { const repo = makeRepo(); expect(add(repo, "a").id).not.toBe(add(repo, "b").id); });
});

describe("KeysRepo.findByHash", () => {
  it("finds a key by its hash", () => { const repo = makeRepo(); const secret = generateKeySecret(); const row = repo.create({ name: "x", owner: "" }, secret, NOW); expect(repo.findByHash(secret.hash)?.id).toBe(row.id); });
  it("returns null for an unknown hash", () => expect(makeRepo().findByHash("deadbeef")).toBeNull());
});

describe("KeysRepo.update", () => {
  it("changes the quota limits", () => { const repo = makeRepo(); const row = add(repo); const updated = repo.update(row.id, { limit5h: 1000, limitMonth: 50_000 }); expect(updated?.limit5h).toBe(1000); expect(updated?.limitMonth).toBe(50_000); expect(updated?.limit7d).toBeNull(); });
  it("clears a limit when set to null", () => { const repo = makeRepo(); const row = add(repo, "laptop", 500); expect(repo.update(row.id, { limit5h: null })?.limit5h).toBeNull(); });
  it("leaves untouched fields alone", () => { const repo = makeRepo(); const row = add(repo); expect(repo.update(row.id, { enabled: false })?.name).toBe("laptop"); });
  it("returns null for an unknown id", () => expect(makeRepo().update("nope", { enabled: false })).toBeNull());
});

describe("KeysRepo.revoke", () => {
  it("stamps revokedAt", () => { const repo = makeRepo(); const row = add(repo); expect(repo.revoke(row.id, NOW)).toBe(true); expect(repo.findById(row.id)?.revokedAt).toBe(NOW); });
  it("returns false for an unknown id", () => expect(makeRepo().revoke("nope", NOW)).toBe(false));
});

describe("KeysRepo.touchLastUsed", () => {
  it("records the last use timestamp", () => { const repo = makeRepo(); const row = add(repo); expect(row.lastUsedAt).toBeNull(); repo.touchLastUsed(row.id, NOW + 5); expect(repo.findById(row.id)?.lastUsedAt).toBe(NOW + 5); });
});
