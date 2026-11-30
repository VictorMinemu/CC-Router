import { describe, expect, it } from "vitest";
import { generateKeySecret } from "../keys/key-secret.js";
import { KeyRegistry } from "../keys/registry.js";
import { HOUR_MS, hourStart } from "../keys/windows.js";
import { openDatabase, runMigrations } from "../storage/db.js";
import { KeysRepo } from "../storage/keys-repo.js";
const NOW = Date.UTC(2026, 7, 31, 12, 30), H = hourStart(NOW);
function setup(legacySecret?: string) { const db = openDatabase(":memory:"); runMigrations(db); const repo = new KeysRepo(db); return { repo, registry: new KeyRegistry({ repo, legacySecret }) }; }
function addKey(repo: KeysRepo, limits: { limit5h?: number | null } = {}) { const secret = generateKeySecret(); const row = repo.create({ name: "k", owner: "v", ...limits }, secret, NOW); return { secret: secret.secret, row }; }
describe("KeyRegistry.resolve", () => {
  it("resolves a known key", () => { const { repo, registry } = setup(), { secret, row } = addKey(repo); registry.reload(); expect(registry.resolve(secret)).toEqual({ kind: "ok", key: expect.objectContaining({ id: row.id }) }); });
  it("reports an unknown secret", () => { const { registry } = setup(); registry.reload(); expect(registry.resolve("ccr_nope")).toEqual({ kind: "unknown" }); });
  it("accepts the legacy proxySecret", () => { const { registry } = setup("cc-rtr-legacy"); registry.reload(); expect(registry.resolve("cc-rtr-legacy")).toEqual({ kind: "legacy" }); });
  it("does not accept legacy when none configured", () => { const { registry } = setup(); registry.reload(); expect(registry.resolve("cc-rtr-legacy")).toEqual({ kind: "unknown" }); });
  it("rejects a revoked key", () => { const { repo, registry } = setup(), { secret, row } = addKey(repo); repo.revoke(row.id, NOW); registry.reload(); expect(registry.resolve(secret)).toMatchObject({ kind: "rejected", reason: "revoked" }); });
  it("rejects a disabled key", () => { const { repo, registry } = setup(), { secret, row } = addKey(repo); repo.update(row.id, { enabled: false }); registry.reload(); expect(registry.resolve(secret)).toMatchObject({ kind: "rejected", reason: "disabled" }); });
  it("rejects an expired key", () => { const { repo, registry } = setup(), { secret, row } = addKey(repo); repo.update(row.id, { expiresAt: NOW - 1 }); registry.reload(); expect(registry.resolve(secret, NOW)).toMatchObject({ kind: "rejected", reason: "expired" }); });
  it("accepts future expiry", () => { const { repo, registry } = setup(), { secret, row } = addKey(repo); repo.update(row.id, { expiresAt: NOW + HOUR_MS }); registry.reload(); expect(registry.resolve(secret, NOW)).toMatchObject({ kind: "ok" }); });
  it("only sees keys created before reload", () => { const { repo, registry } = setup(); registry.reload(); const { secret } = addKey(repo); expect(registry.resolve(secret)).toEqual({ kind: "unknown" }); registry.reload(); expect(registry.resolve(secret)).toMatchObject({ kind: "ok" }); });
});
describe("KeyRegistry quota accounting", () => {
  it("allows a key with no limits", () => { const { repo, registry } = setup(), { row } = addKey(repo); registry.reload(); registry.recordUsage(row.id, NOW, 1e6); expect(registry.quotaFor(row.id, NOW)).toEqual({ allowed: true }); });
  it("blocks at limit", () => { const { repo, registry } = setup(), { row } = addKey(repo, { limit5h: 100 }); registry.reload(); registry.recordUsage(row.id, NOW, 100); expect(registry.quotaFor(row.id, NOW)).toMatchObject({ allowed: false, window: "5h", used: 100, limit: 100 }); });
  it("includes future resetAt", () => { const { repo, registry } = setup(), { row } = addKey(repo, { limit5h: 100 }); registry.reload(); registry.recordUsage(row.id, NOW, 100); const v = registry.quotaFor(row.id, NOW); if (!v.allowed) expect(v.resetAt).toBeGreaterThan(NOW); });
  it("unblocks after window", () => { const { repo, registry } = setup(), { row } = addKey(repo, { limit5h: 100 }); registry.reload(); registry.recordUsage(row.id, NOW, 100); expect(registry.quotaFor(row.id, NOW + 10 * HOUR_MS)).toEqual({ allowed: true }); });
  it("keeps usage separate", () => { const { repo, registry } = setup(), a = addKey(repo, { limit5h: 100 }), b = addKey(repo, { limit5h: 100 }); registry.reload(); registry.recordUsage(a.row.id, NOW, 100); expect(registry.quotaFor(a.row.id, NOW).allowed).toBe(false); expect(registry.quotaFor(b.row.id, NOW).allowed).toBe(true); });
  it("reports usage per window", () => { const { repo, registry } = setup(), { row } = addKey(repo); registry.reload(); registry.recordUsage(row.id, H - 20 * HOUR_MS, 40); registry.recordUsage(row.id, NOW, 2); expect(registry.usageFor(row.id, NOW)).toEqual({ "5h": 2, "7d": 42, month: 42 }); });
  it("allows unknown id", () => { const { registry } = setup(); registry.reload(); expect(registry.quotaFor("ghost", NOW)).toEqual({ allowed: true }); });
});
describe("KeyRegistry.seed", () => {
  it("rebuilds rings", () => { const { repo, registry } = setup(), { row } = addKey(repo, { limit5h: 100 }); registry.reload(); registry.seed([{ keyId: row.id, hourStart: H, tokens: 150 }]); expect(registry.quotaFor(row.id, NOW).allowed).toBe(false); });
  it("ignores missing keys", () => { const { registry } = setup(); registry.reload(); expect(() => registry.seed([{ keyId: "ghost", hourStart: H, tokens: 1 }])).not.toThrow(); });
});
