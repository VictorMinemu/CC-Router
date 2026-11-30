import { describe, expect, it } from "vitest";
import {
  HOUR_MS,
  RETENTION_HOURS,
  WINDOW_HOURS,
  WINDOW_NAMES,
  hourStart,
  windowStart,
} from "../keys/windows.js";

const T = Date.UTC(2026, 7, 31, 14, 37, 12, 500);

describe("hourStart", () => {
  it("truncates to the top of the hour", () => expect(hourStart(T)).toBe(Date.UTC(2026, 7, 31, 14)));
  it("is a fixed point on an exact hour boundary", () => {
    const exact = Date.UTC(2026, 7, 31, 14);
    expect(hourStart(exact)).toBe(exact);
  });
  it("is idempotent", () => expect(hourStart(hourStart(T))).toBe(hourStart(T)));
});

describe("windowStart", () => {
  it("goes back N whole hours from the current hour, inclusive", () => {
    expect(windowStart(T, 5)).toBe(hourStart(T) - 5 * HOUR_MS);
  });
  it("covers at least the nominal window length", () => {
    expect(T - windowStart(T, 5)).toBeGreaterThanOrEqual(5 * HOUR_MS);
  });
  it("never covers more than one extra hour", () => {
    expect(T - windowStart(T, 5)).toBeLessThan(6 * HOUR_MS);
  });
});

describe("window constants", () => {
  it("defines 5h, 7d and month in hours", () => {
    expect(WINDOW_HOURS["5h"]).toBe(5);
    expect(WINDOW_HOURS["7d"]).toBe(7 * 24);
    expect(WINDOW_HOURS.month).toBe(30 * 24);
  });
  it("lists every window name", () => expect(WINDOW_NAMES).toEqual(["5h", "7d", "month"]));
  it("retains 35 days of buckets, five days beyond the longest window", () => {
    expect(RETENTION_HOURS).toBe(35 * 24);
    expect(RETENTION_HOURS).toBeGreaterThan(WINDOW_HOURS.month);
  });
});
