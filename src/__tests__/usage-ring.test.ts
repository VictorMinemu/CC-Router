import { describe, expect, it } from "vitest";
import { UsageRing } from "../keys/usage-ring.js";
import { HOUR_MS, hourStart } from "../keys/windows.js";

const NOW = Date.UTC(2026, 7, 31, 14, 30);
const H = hourStart(NOW);

describe("UsageRing.add / sum", () => {
  it("starts empty", () => expect(new UsageRing().sum(NOW, 5)).toBe(0));
  it("accumulates tokens inside the current hour", () => {
    const ring = new UsageRing(); ring.add(NOW, 100); ring.add(NOW + 60_000, 50);
    expect(ring.sum(NOW, 5)).toBe(150);
  });
  it("includes tokens from earlier hours inside the window", () => {
    const ring = new UsageRing(); ring.add(H - 3 * HOUR_MS, 10); ring.add(H, 5);
    expect(ring.sum(NOW, 5)).toBe(15);
  });
  it("excludes tokens older than the window", () => {
    const ring = new UsageRing(); ring.add(H - 9 * HOUR_MS, 999); ring.add(H, 7);
    expect(ring.sum(NOW, 5)).toBe(7);
  });
  it("keeps windows independent", () => {
    const ring = new UsageRing(); ring.add(H - 20 * HOUR_MS, 40); ring.add(H, 2);
    expect(ring.sum(NOW, 5)).toBe(2); expect(ring.sum(NOW, 7 * 24)).toBe(42);
  });
});

describe("UsageRing.seed", () => {
  it("loads a pre-aggregated bucket", () => {
    const ring = new UsageRing(); ring.seed(H - HOUR_MS, 500); expect(ring.sum(NOW, 5)).toBe(500);
  });
  it("adds to an existing bucket rather than replacing it", () => {
    const ring = new UsageRing(); ring.seed(H, 100); ring.seed(H, 25); expect(ring.sum(NOW, 5)).toBe(125);
  });
});

describe("UsageRing.prune", () => {
  it("drops buckets beyond the retention horizon", () => {
    const ring = new UsageRing(); ring.seed(hourStart(NOW - 40 * 24 * HOUR_MS), 1); ring.seed(H, 1); ring.prune(NOW);
    expect(ring.size()).toBe(1);
  });
  it("keeps buckets inside the retention horizon", () => {
    const ring = new UsageRing(); ring.seed(hourStart(NOW - 10 * 24 * HOUR_MS), 1); ring.prune(NOW);
    expect(ring.size()).toBe(1);
  });
  it("prunes automatically as entries are added", () => {
    const ring = new UsageRing(); ring.seed(hourStart(NOW - 40 * 24 * HOUR_MS), 1); ring.add(NOW, 1);
    expect(ring.size()).toBe(1);
  });
});

describe("UsageRing.resetAt", () => {
  it("returns the moment the window drops back under the limit", () => {
    const ring = new UsageRing(); ring.add(H - 4 * HOUR_MS, 80); ring.add(H, 40);
    expect(ring.resetAt(NOW, 5, 100)).toBe(H - 4 * HOUR_MS + 6 * HOUR_MS);
  });
  it("returns the next hour boundary when a single bucket already clears it", () => {
    const ring = new UsageRing(); ring.add(H - 5 * HOUR_MS, 200);
    expect(ring.resetAt(NOW, 5, 100)).toBe(H + HOUR_MS);
  });
  it("returns now when already under the limit", () => {
    const ring = new UsageRing(); ring.add(H, 1); expect(ring.resetAt(NOW, 5, 100)).toBe(NOW);
  });
});
