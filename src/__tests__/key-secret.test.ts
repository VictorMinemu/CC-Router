import { createHash } from "crypto";
import { describe, expect, it } from "vitest";
import {
  formatKeyDisplay,
  generateKeySecret,
  hashKeySecret,
  KEY_PREFIX,
} from "../keys/key-secret.js";

describe("generateKeySecret", () => {
  it("produces a secret with the ccr_ prefix", () => {
    expect(generateKeySecret().secret.startsWith(KEY_PREFIX)).toBe(true);
  });

  it("produces distinct secrets on every call", () => {
    const seen = new Set(Array.from({ length: 200 }, () => generateKeySecret().secret));
    expect(seen.size).toBe(200);
  });

  it("carries 32 bytes of entropy encoded as base64url", () => {
    const body = generateKeySecret().secret.slice(KEY_PREFIX.length);
    expect(body).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(body, "base64url").length).toBe(32);
  });

  it("returns a hash matching hashKeySecret", () => {
    const generated = generateKeySecret();
    expect(generated.hash).toBe(hashKeySecret(generated.secret));
  });

  it("returns the first 8 characters as prefix and the last 4 as last4", () => {
    const generated = generateKeySecret();
    expect(generated.prefix).toBe(generated.secret.slice(0, 8));
    expect(generated.last4).toBe(generated.secret.slice(-4));
  });
});

describe("hashKeySecret", () => {
  it("is SHA-256 in lowercase hex", () => {
    expect(hashKeySecret("ccr_test")).toBe(
      createHash("sha256").update("ccr_test", "utf-8").digest("hex"),
    );
  });

  it("is stable across calls", () => {
    expect(hashKeySecret("ccr_abc")).toBe(hashKeySecret("ccr_abc"));
  });

  it("differs for different inputs", () => {
    expect(hashKeySecret("ccr_a")).not.toBe(hashKeySecret("ccr_b"));
  });
});

describe("formatKeyDisplay", () => {
  it("joins prefix and last4 with an ellipsis", () => {
    expect(formatKeyDisplay("ccr_a1b2", "f9x3")).toBe("ccr_a1b2…f9x3");
  });
});
