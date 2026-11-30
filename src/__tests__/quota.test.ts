import { describe, expect, it } from "vitest";
import { checkQuota, limitsOf, type QuotaLimits, type QuotaUsage } from "../keys/quota.js";
import type { ApiKeyRow } from "../storage/keys-repo.js";
const NONE: QuotaLimits = { "5h": null, "7d": null, month: null };
const ZERO: QuotaUsage = { "5h": 0, "7d": 0, month: 0 };
describe("checkQuota", () => {
  it("allows when every limit is unset", () => expect(checkQuota(NONE, { "5h": 9e9, "7d": 9e9, month: 9e9 })).toEqual({ allowed: true }));
  it("allows when usage is below the limit", () => expect(checkQuota({ ...NONE, "5h": 100 }, { ...ZERO, "5h": 99 })).toEqual({ allowed: true }));
  it("blocks when usage reaches the limit exactly", () => expect(checkQuota({ ...NONE, "5h": 100 }, { ...ZERO, "5h": 100 })).toEqual({ allowed: false, window: "5h", used: 100, limit: 100 }));
  it("blocks when usage overshoots the limit", () => expect(checkQuota({ ...NONE, "5h": 100 }, { ...ZERO, "5h": 250 })).toEqual({ allowed: false, window: "5h", used: 250, limit: 100 }));
  it("reports the 7d window when that is exhausted", () => expect(checkQuota({ ...NONE, "7d": 10 }, { ...ZERO, "7d": 10 })).toEqual({ allowed: false, window: "7d", used: 10, limit: 10 }));
  it("reports the month window when that is exhausted", () => expect(checkQuota({ ...NONE, month: 10 }, { ...ZERO, month: 10 })).toEqual({ allowed: false, window: "month", used: 10, limit: 10 }));
  it("reports the shortest exhausted window first", () => expect(checkQuota({ "5h": 10, "7d": 10, month: 10 }, { "5h": 10, "7d": 10, month: 10 })).toMatchObject({ window: "5h" }));
  it("treats a limit of zero as blocking everything", () => expect(checkQuota({ ...NONE, "5h": 0 }, ZERO)).toEqual({ allowed: false, window: "5h", used: 0, limit: 0 }));
});
describe("limitsOf", () => {
  it("projects a key row onto the window-keyed shape", () => expect(limitsOf({ limit5h: 1, limit7d: 2, limitMonth: 3 } as ApiKeyRow)).toEqual({ "5h": 1, "7d": 2, month: 3 }));
});
