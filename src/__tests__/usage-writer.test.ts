import { describe, expect, it, vi } from "vitest";
import { UsageWriter } from "../keys/usage-writer.js";
import type { UsageEventInput } from "../storage/usage-repo.js";
function evt(ts = 1): UsageEventInput { return { ts, keyId: "k1", accountId: "a", model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, statusCode: 200, durationMs: 1, path: "/v1/messages", source: "cli", error: null }; }
function fakeRepo() { const batches: UsageEventInput[][] = []; return { batches, insertBatch: (e: UsageEventInput[]) => { batches.push(e); } }; }
describe("UsageWriter", () => {
  it("buffers without writing", () => { const r = fakeRepo(), w = new UsageWriter(r); w.enqueue(evt()); expect(r.batches).toHaveLength(0); expect(w.buffered()).toBe(1); });
  it("flushes whole buffer", () => { const r = fakeRepo(), w = new UsageWriter(r); w.enqueue(evt(1)); w.enqueue(evt(2)); w.flush(); expect(r.batches).toEqual([[evt(1), evt(2)]]); expect(w.buffered()).toBe(0); });
  it("skips empty flush", () => { const r = fakeRepo(); new UsageWriter(r).flush(); expect(r.batches).toHaveLength(0); });
  it("drops oldest past cap", () => { const r = fakeRepo(), w = new UsageWriter(r, { maxBuffered: 2 }); w.enqueue(evt(1)); w.enqueue(evt(2)); w.enqueue(evt(3)); w.flush(); expect(r.batches[0]).toEqual([evt(2), evt(3)]); expect(w.dropped()).toBe(1); });
  it("keeps events when write fails", () => { const w = new UsageWriter({ insertBatch: () => { throw new Error("disk full"); } }); w.enqueue(evt()); w.flush(); expect(w.buffered()).toBe(1); });
  it("reports failure without throwing", () => { const onError = vi.fn(), w = new UsageWriter({ insertBatch: () => { throw new Error("disk full"); } }, { onError }); w.enqueue(evt()); expect(() => w.flush()).not.toThrow(); expect(onError).toHaveBeenCalledOnce(); });
  it("retries events", () => { let fail = true; const batches: UsageEventInput[][] = []; const w = new UsageWriter({ insertBatch: (e) => { if (fail) throw new Error("transient"); batches.push(e); } }); w.enqueue(evt(7)); w.flush(); fail = false; w.flush(); expect(batches).toEqual([[evt(7)]]); });
  it("flushes on interval and stops", () => { vi.useFakeTimers(); const r = fakeRepo(), w = new UsageWriter(r, { flushIntervalMs: 1000 }); w.start(); w.enqueue(evt()); vi.advanceTimersByTime(1000); expect(r.batches).toHaveLength(1); w.stop(); w.enqueue(evt()); vi.advanceTimersByTime(5000); expect(r.batches).toHaveLength(1); vi.useRealTimers(); });
});
