import { describe, expect, it } from "vitest";
import { HOUR_MS, hourStart } from "../keys/windows.js";
import { openDatabase, runMigrations } from "../storage/db.js";
import { UsageRepo, billableTokens, type UsageEventInput } from "../storage/usage-repo.js";
const NOW = Date.UTC(2026, 7, 31, 12, 30), H = hourStart(NOW);
function makeRepo() { const db = openDatabase(":memory:"); runMigrations(db); return new UsageRepo(db); }
function evt(over: Partial<UsageEventInput> = {}): UsageEventInput { return { ts: NOW, keyId: "k1", accountId: "acc1", model: "claude-sonnet-5", inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheCreationTokens: 3, statusCode: 200, durationMs: 1234, path: "/v1/messages", source: "cli", error: null, ...over }; }
describe("billableTokens", () => {
  it("sums all token counters", () => expect(billableTokens(evt())).toBe(20));
  it("is zero with no tokens", () => expect(billableTokens(evt({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }))).toBe(0));
});
describe("UsageRepo.insertBatch", () => {
  it("persists every event", () => { const r = makeRepo(); r.insertBatch([evt(), evt(), evt()]); expect(r.countEvents()).toBe(3); });
  it("accepts an empty batch", () => { const r = makeRepo(); r.insertBatch([]); expect(r.countEvents()).toBe(0); });
  it("rolls up hourly", () => { const r = makeRepo(); r.insertBatch([evt(), evt()]); expect(r.bucketsSince(H - HOUR_MS)).toEqual([{ keyId: "k1", hourStart: H, tokens: 40 }]); });
  it("accumulates across batches", () => { const r = makeRepo(); r.insertBatch([evt()]); r.insertBatch([evt()]); expect(r.bucketsSince(H - HOUR_MS)).toEqual([{ keyId: "k1", hourStart: H, tokens: 40 }]); });
  it("separates hours", () => { const r = makeRepo(); r.insertBatch([evt(), evt({ ts: NOW - 2 * HOUR_MS })]); expect(r.bucketsSince(H - 3 * HOUR_MS)).toHaveLength(2); });
  it("accepts legacy events without key", () => { const r = makeRepo(); r.insertBatch([evt({ keyId: null })]); expect(r.countEvents()).toBe(1); expect(r.bucketsSince(H - HOUR_MS)).toEqual([]); });
});
describe("UsageRepo.bucketsSince", () => {
  it("excludes old buckets", () => { const r = makeRepo(); r.insertBatch([evt({ ts: NOW - 10 * HOUR_MS })]); expect(r.bucketsSince(H)).toEqual([]); });
  it("rebuilds from raw events", () => { const r = makeRepo(); r.insertBatch([evt()]); r.rawDb().exec("UPDATE usage_hourly SET tokens = 999999"); expect(r.bucketsSince(H - HOUR_MS)).toEqual([{ keyId: "k1", hourStart: H, tokens: 20 }]); });
});
describe("UsageRepo.pruneBefore", () => {
  it("deletes old events", () => { const r = makeRepo(); r.insertBatch([evt({ ts: NOW - 40 * 24 * HOUR_MS }), evt()]); expect(r.pruneBefore(NOW - 35 * 24 * HOUR_MS)).toBe(1); expect(r.countEvents()).toBe(1); });
  it("keeps rollups", () => { const r = makeRepo(); r.insertBatch([evt({ ts: NOW - 40 * 24 * HOUR_MS })]); r.pruneBefore(NOW); const row = r.rawDb().prepare("SELECT COUNT(*) AS n FROM usage_hourly").get() as { n: number }; expect(row.n).toBe(1); });
});
