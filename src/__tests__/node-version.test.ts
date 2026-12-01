import { describe, expect, it } from "vitest";
import { MIN_NODE_DESCRIPTION, supportsUnflaggedSqlite } from "../utils/node-version.js";

describe("supportsUnflaggedSqlite", () => {
  it("rejects Node 22 releases where node:sqlite still needs --experimental-sqlite", () => {
    for (const v of ["22.5.0", "22.10.1", "22.12.0", "23.0.0", "23.3.0", "20.18.0"]) {
      expect(supportsUnflaggedSqlite(v), v).toBe(false);
    }
  });

  it("accepts releases where node:sqlite is available without a flag", () => {
    for (const v of ["22.13.0", "22.17.1", "23.4.0", "24.0.0", "26.1.0"]) {
      expect(supportsUnflaggedSqlite(v), v).toBe(true);
    }
  });

  it("describes the requirement", () => {
    expect(MIN_NODE_DESCRIPTION).toBe(">=22.13.0 <23 || >=23.4.0");
  });
});
