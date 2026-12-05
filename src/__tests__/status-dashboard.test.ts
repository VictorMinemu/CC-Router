import { once } from "node:events";
import express from "express";
import { describe, expect, it } from "vitest";
import { HOUR_MS } from "../keys/windows.js";
import { readCodexUsageLimits } from "../providers/openai/codex-transport.js";
import { mountStatusRoutes, resolveSince, stripDashboardCookie } from "../proxy/status-route.js";
import { openDatabase, runMigrations } from "../storage/db.js";
import { queryUsageStats } from "../storage/stats-repo.js";
import { UsageRepo, type UsageEventInput } from "../storage/usage-repo.js";
import { configuredStatusOrigin, statusLink } from "../utils/status-link.js";

const HOUR = Date.UTC(2026, 11, 3, 12);
const NOW = HOUR + 30 * 60_000;

describe("dashboard access links", () => {
  it("prefers a public address at startup and supports an explicit HTTPS origin", () => {
    const addresses = ["172.18.0.3", "192.168.1.2", "203.0.113.5"];
    expect(statusLink("0.0.0.0", 3456, "example", undefined, addresses))
      .toBe("http://203.0.113.5:3456/cc-router/status#token=example");
    expect(statusLink("0.0.0.0", 3456, "example", configuredStatusOrigin("https://router.example"), addresses))
      .toBe("https://router.example/cc-router/status#token=example");
    expect(statusLink("127.0.0.1", 3456, "example", undefined, addresses))
      .toBe("http://localhost:3456/cc-router/status#token=example");
    expect(configuredStatusOrigin("https://account:secret@router.example")).toBeUndefined();
  });
});

describe("dashboard fixed token", () => {
  const mount = (token?: string) => mountStatusRoutes(express(), {
    getLive: () => ({ status: "ok", version: "test", mode: "test", uptime: 0, accounts: [] }),
    getUsage: () => null,
    token,
  });

  it("uses a configured token so the dashboard link survives restarts", () => {
    const fixed = "a".repeat(20) + "B".repeat(12) + "_-";
    expect(mount(fixed).token).toBe(fixed);
    expect(mount(fixed).token).toBe(mount(fixed).token);
  });

  it("falls back to a random token when the configured one is missing or too weak", () => {
    expect(mount().token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mount("short").token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mount("has spaces " + "x".repeat(40)).token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mount().token).not.toBe(mount().token);
  });
});

describe("dashboard browser sessions", () => {
  it("requires its own session, even when the proxy has no API authentication", async () => {
    const app = express();
    let now = NOW;
    const access = mountStatusRoutes(app, {
      now: () => now,
      getLive: () => ({ status: "ok", version: "test", mode: "test", uptime: 0, accounts: [] }),
      getUsage: () => null,
    });
    app.use(stripDashboardCookie);
    app.get("/cc-router/fallback", (req, res) => res.json({ cookie: req.headers.cookie }));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    const base = `http://127.0.0.1:${address.port}/cc-router`;
    const stats = () => fetch(base + "/stats");
    try {
      expect((await stats()).status).toBe(401);
      const page = await fetch(base + "/status");
      expect(await page.text()).not.toContain('id="dashboard"');
      expect(page.headers.get("cache-control")).toBe("no-store");

      const token = access.token;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect((await fetch(base + "/status/session?token=" + token, { method: "POST" })).status).toBe(401);
      expect((await fetch(base + "/stats", { headers: { authorization: "Bearer " + token } })).status).toBe(401);
      const signIn = () => fetch(base + "/status/session", {
        method: "POST",
        headers: { "x-cc-router-status-token": token, "x-forwarded-proto": "https" },
      });
      const signedIn = await signIn();
      expect(signedIn.status).toBe(204);
      const rawCookie = signedIn.headers.get("set-cookie")!;
      expect(rawCookie).toContain("HttpOnly");
      expect(rawCookie).toContain("SameSite=Strict");
      expect(rawCookie).toContain("Secure");
      expect(rawCookie).not.toContain(token);
      const headers = { cookie: rawCookie.split(";")[0] };
      expect((await fetch(base + "/stats", { headers })).status).toBe(200);
      const fallback = await fetch(base + "/fallback", { headers: { cookie: headers.cookie + "; unrelated=1" } });
      expect(await fallback.json()).toEqual({ cookie: "unrelated=1" });
      expect(await (await fetch(base + "/status/", { headers })).text()).toContain('id="dashboard"');
      expect((await fetch(base + "/status/session", { method: "DELETE", headers })).status).toBe(204);
      expect((await fetch(base + "/stats", { headers })).status).toBe(401);

      const secondCookie = (await signIn()).headers.get("set-cookie")!.split(";")[0];
      now += 8 * 24 * HOUR_MS;
      expect((await fetch(base + "/stats", { headers: { cookie: secondCookie } })).status).toBe(401);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe("dashboard ranges", () => {
  it("rejects unsupported, repeated and nonnumeric query values", () => {
    for (const query of [
      { range: "__proto__" },
      { range: ["24h", "all"] },
      { since: ["0", "1"] },
      { since: "" },
      { since: "0x10" },
      { since: String(NOW + 1) },
    ]) expect(resolveSince(query, NOW)).toBeNull();
    expect(resolveSince({ range: "all" }, NOW)).toBe(0);
    expect(resolveSince({ range: "7d" }, NOW)).toBe(NOW - 168 * HOUR_MS);
  });

  it("uses the same first hour for rollups and raw details and keeps the prior hour out", () => {
    const db = openDatabase(":memory:");
    try {
      runMigrations(db);
      const repo = new UsageRepo(db);
      const sample: UsageEventInput = {
        ts: HOUR, keyId: null, accountId: "work", model: "gpt-6.2-sol",
        inputTokens: 10, outputTokens: 2, cacheReadTokens: 5, cacheCreationTokens: 0,
        statusCode: 200, durationMs: 250, path: "/v1/responses", source: "test",
      };
      repo.insertBatch([
        { ...sample, ts: HOUR - 1 },
        { ...sample, completedDurationMs: 250 },
        { ...sample, ts: HOUR + 1, durationMs: 850, completedDurationMs: 850 },
        { ...sample, ts: HOUR + 2, statusCode: 429, durationMs: 5000 },
      ]);
      const report = queryUsageStats(db, { since: HOUR + 15 * 60_000, until: NOW });
      expect(report.since).toBe(HOUR);
      expect(report.totals).toMatchObject({ requests: 3, errors: 1, tokens: 51, inputTokens: 30, p50Ms: 250, p95Ms: 850 });
      expect(report.previous?.requests).toBe(1);
      expect(report.allTime.requests).toBe(4);
      expect(report.recent).toHaveLength(3);

      repo.pruneBefore(HOUR);
      const allTime = queryUsageStats(db, { since: 0, until: NOW });
      expect(allTime.totals.requests).toBe(4);
      expect(allTime.detailRequests).toBe(3);
      expect(allTime.recent).toHaveLength(3);
    } finally {
      db.close();
    }
  });

  it("aggregates API-key token counts and measured throughput without returning identifiers", () => {
    const db = openDatabase(":memory:");
    try {
      runMigrations(db);
      const repo = new UsageRepo(db);
      const event: UsageEventInput = {
        ts: HOUR, keyId: "service-key-id", accountId: "private-account", model: "model",
        inputTokens: 50, outputTokens: 50, cacheReadTokens: 0, cacheCreationTokens: 0,
        statusCode: 200, durationMs: 100, path: "/v1/responses", source: "test",
      };
      repo.insertBatch([
        { ...event, completedDurationMs: 1000 },
        { ...event, completedDurationMs: 3000, outputTokens: 150 },
        { ...event, completedDurationMs: 50, statusCode: 429 },
        { ...event, keyId: null, completedDurationMs: 100 },
        event,
      ]);
      const report = queryUsageStats(db, { since: HOUR, until: NOW });
      expect(report.apiKeyTelemetry).toEqual({ requests: 4, tokens: 500, outputTokensPerSecond: 50 });

      repo.pruneBefore(HOUR + 1);
      expect(queryUsageStats(db, { since: HOUR, until: NOW }).apiKeyTelemetry)
        .toEqual({ requests: 4, tokens: 500, outputTokensPerSecond: null });
    } finally {
      db.close();
    }
  });
});

describe("Codex subscription windows", () => {
  it("keeps a reported 0% but ignores a window without a usage reading", () => {
    const headers = new Headers({
      "x-codex-primary-window-minutes": "300",
      "x-codex-secondary-window-minutes": "10080",
      "x-codex-secondary-used-percent": "0",
      "x-codex-secondary-reset-after-seconds": "600",
    });
    expect(readCodexUsageLimits(headers, NOW)).toMatchObject({
      primary: null,
      secondary: { windowMinutes: 10080, usedPercent: 0, resetAt: NOW / 1000 + 600 },
      lastUpdated: NOW,
    });
  });
});
