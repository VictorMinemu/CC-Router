import { describe, expect, it, vi } from "vitest";
import { generateKeySecret } from "../keys/key-secret.js";
import { KeyRegistry } from "../keys/registry.js";
import { createKeyAuthMiddleware } from "../proxy/auth-middleware.js";
import { openDatabase, runMigrations } from "../storage/db.js";
import { KeysRepo } from "../storage/keys-repo.js";

const NOW = Date.UTC(2026, 11, 1, 12, 0);

function makeRes() {
  const r: any = {
    statusCode: 0,
    body: undefined,
    headers: {},
    status(n: number) { r.statusCode = n; return r; },
    json(v: unknown) { r.body = v; return r; },
    set(k: string, v: string) { r.headers[k.toLowerCase()] = v; return r; },
  };
  return r;
}

function makeReq(path: string, headers: Record<string, string> = {}, remoteAddress = "203.0.113.7") {
  return { path, headers, socket: { remoteAddress } } as any;
}

function makeSetup(opts: { legacySecret?: string } = {}) {
  const db = openDatabase(":memory:");
  runMigrations(db);
  const repo = new KeysRepo(db);
  const secret = generateKeySecret();
  repo.create({ name: "service", owner: "team" }, secret, NOW);
  const registry = new KeyRegistry({ repo, legacySecret: opts.legacySecret });
  registry.reload();
  const mw = createKeyAuthMiddleware({ registry, legacySecret: opts.legacySecret, now: () => NOW });
  return { mw, serviceKey: secret.secret };
}

describe("admin routes require the admin secret", () => {
  it("rejects a service key on /cc-router/accounts with 403", () => {
    const { mw, serviceKey } = makeSetup({ legacySecret: "admin" });
    const res = makeRes();
    const next = vi.fn();
    mw(makeReq("/cc-router/accounts", { authorization: `Bearer ${serviceKey}` }), res, next);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("rejects a service key on /cc-router/models with 403", () => {
    const { mw, serviceKey } = makeSetup({ legacySecret: "admin" });
    const res = makeRes();
    mw(makeReq("/cc-router/models", { authorization: `Bearer ${serviceKey}` }), res, vi.fn());
    expect(res.statusCode).toBe(403);
  });

  it("lets the admin secret through on admin routes", () => {
    const { mw } = makeSetup({ legacySecret: "admin" });
    const next = vi.fn();
    mw(makeReq("/cc-router/accounts", { authorization: "Bearer admin" }), makeRes(), next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("still lets a service key use inference routes", () => {
    const { mw, serviceKey } = makeSetup({ legacySecret: "admin" });
    const next = vi.fn();
    mw(makeReq("/v1/chat/completions", { authorization: `Bearer ${serviceKey}` }), makeRes(), next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("without an admin secret, refuses unauthenticated admin requests from any address", () => {
    const { mw } = makeSetup();
    for (const address of ["127.0.0.1", "203.0.113.7"]) {
      const res = makeRes();
      const next = vi.fn();
      mw(makeReq("/cc-router/accounts", {}, address), res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(401);
    }
  });

  it("without an admin secret, still rejects a service key on admin routes", () => {
    const { mw, serviceKey } = makeSetup();
    const res = makeRes();
    mw(makeReq("/cc-router/accounts", { authorization: `Bearer ${serviceKey}` }, "127.0.0.1"), res, vi.fn());
    expect(res.statusCode).toBe(403);
  });

  it("cannot be bypassed with different letter case (Express routes case-insensitively)", () => {
    const { mw, serviceKey } = makeSetup({ legacySecret: "admin" });
    for (const path of ["/CC-Router/accounts", "/cc-ROUTER/models"]) {
      const res = makeRes();
      const next = vi.fn();
      mw(makeReq(path, { authorization: `Bearer ${serviceKey}` }), res, next);
      expect(res.statusCode).toBe(403);
      expect(next).not.toHaveBeenCalled();
    }
  });

  it("keeps health public", () => {
    const { mw } = makeSetup({ legacySecret: "admin" });
    const next = vi.fn();
    mw(makeReq("/cc-router/health"), makeRes(), next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("protects the stats admin fallback", () => {
    const { mw, serviceKey } = makeSetup({ legacySecret: "admin" });
    for (const [headers, status] of [
      [{}, 401],
      [{ authorization: `Bearer ${serviceKey}` }, 403],
    ] as const) {
      const next = vi.fn();
      const res = makeRes();
      mw(makeReq("/cc-router/stats", headers), res, next);
      expect(res.statusCode).toBe(status);
      expect(next).not.toHaveBeenCalled();
    }
  });
});

describe("fail closed when the keys store is broken", () => {
  it("returns 503 instead of opening the proxy when failClosed is set", () => {
    const mw = createKeyAuthMiddleware({ registry: null, failClosed: true });
    const res = makeRes();
    const next = vi.fn();
    mw(makeReq("/v1/messages"), res, next);
    expect(res.statusCode).toBe(503);
    expect(next).not.toHaveBeenCalled();
  });

  it("still accepts the admin secret while failing closed", () => {
    const mw = createKeyAuthMiddleware({ registry: null, legacySecret: "admin", failClosed: true });
    const next = vi.fn();
    mw(makeReq("/v1/messages", { authorization: "Bearer admin" }), makeRes(), next);
    expect(next).toHaveBeenCalledOnce();
  });
});

describe("OpenAI error envelope on every OpenAI-compatible path", () => {
  for (const path of ["/v1/images/generations", "/v1/responses", "/v1/models"]) {
    it(`uses the OpenAI envelope on ${path}`, () => {
      const { mw } = makeSetup({ legacySecret: "admin" });
      const res = makeRes();
      mw(makeReq(path, { authorization: "Bearer nope" }), res, vi.fn());
      expect(res.statusCode).toBe(401);
      expect(res.body.error.type).toBe("authentication_error");
      expect(res.body.type).toBeUndefined();
    });
  }
});
