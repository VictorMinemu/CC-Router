import express from "express";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { createServer } from "http";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeySecret } from "../keys/key-secret.js";
import { findKeyByRef } from "../keys/key-ref.js";
import { KeyRegistry } from "../keys/registry.js";
import { claudeEmulatedParams, validateChatCompletionRequest } from "../protocol/chat-completions.js";
import type { ChatCompletionRequest } from "../protocol/chat-completions-types.js";
import { createKeyAuthMiddleware } from "../proxy/auth-middleware.js";
import { mountImagesRoute } from "../proxy/images-route.js";
import { openDatabase, probeKeyCount, runMigrations } from "../storage/db.js";
import { KeysRepo, type ApiKeyRow } from "../storage/keys-repo.js";

const NOW = Date.UTC(2026, 11, 1, 12, 0);
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function tmpPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "ccr-followup-"));
  dirs.push(dir);
  return join(dir, "router.db");
}

describe("incomplete image generation without an image is still billed", () => {
  it("reports the provider's usage to onUsage", async () => {
    const onUsage = vi.fn();
    const upstream = () => new Response(
      `data: ${JSON.stringify({ type: "response.incomplete", response: { status: "incomplete", usage: { input_tokens: 800, output_tokens: 1200 } } })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
    const account: any = { id: "o", accessToken: "t", enabled: true };
    const app = express();
    mountImagesRoute(app, { getOpenAIAccount: () => account, forwardOpenAI: async () => upstream(), onUsage } as any);
    const server = createServer(app);
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    try {
      await fetch(`http://127.0.0.1:${port}/v1/images/generations`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "x" }),
      });
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }
    expect(onUsage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ usage: { inputTokens: 800, outputTokens: 1200 } }));
  });
});

describe("admin routes are never opened by the socket address alone", () => {
  it("rejects an unauthenticated loopback request once keys exist and no admin secret is set", () => {
    const db = openDatabase(":memory:");
    runMigrations(db);
    const repo = new KeysRepo(db);
    repo.create({ name: "svc", owner: "" }, generateKeySecret(), NOW);
    const registry = new KeyRegistry({ repo });
    registry.reload();
    const mw = createKeyAuthMiddleware({ registry, now: () => NOW });
    const res: any = { statusCode: 0, status(n: number) { res.statusCode = n; return res; }, json() { return res; }, set() { return res; } };
    const next = vi.fn();
    mw({ path: "/cc-router/accounts", headers: {}, socket: { remoteAddress: "127.0.0.1" } } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
  });
});

describe("probeKeyCount decides whether a broken store must fail closed", () => {
  it("returns 0 for a database without keys", () => {
    const path = tmpPath();
    const db = openDatabase(path);
    runMigrations(db);
    db.close();
    expect(probeKeyCount(path)).toBe(0);
  });

  it("returns the number of keys", () => {
    const path = tmpPath();
    const db = openDatabase(path);
    runMigrations(db);
    new KeysRepo(db).create({ name: "svc", owner: "" }, generateKeySecret(), NOW);
    db.close();
    expect(probeKeyCount(path)).toBe(1);
  });

  it("returns null when the file cannot be read as a database", () => {
    const path = tmpPath();
    writeFileSync(path, "not sqlite");
    expect(probeKeyCount(path)).toBeNull();
  });
});

describe("key lookup by a reused name", () => {
  it("prefers the active key over revoked ones with the same name", () => {
    const rows = [
      { id: "1111", name: "bob", revokedAt: NOW },
      { id: "2222", name: "bob", revokedAt: null },
    ] as ApiKeyRow[];
    expect(findKeyByRef(rows, "bob")).toEqual({ kind: "found", key: rows[1] });
  });
});

describe("IPv6 forms that embed an internal IPv4 address", () => {
  const check = (url: string) =>
    validateChatCompletionRequest({ model: "openai/x", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }] });

  it("rejects IPv4-compatible and NAT64 encodings of private addresses", () => {
    for (const url of ["http://[::127.0.0.1]/a.png", "http://[::7f00:1]/a.png", "http://[64:ff9b::a00:1]/a.png", "http://[64:ff9b::127.0.0.1]/a.png"]) {
      expect(check(url), url).toContain("safe public http");
    }
  });

  it("still accepts a NAT64 encoding of a public address", () => {
    expect(check("http://[64:ff9b::808:808]/a.png")).toBeNull();
  });
});

describe("emulation is declared only when it actually happens", () => {
  it("does not declare response_format for json_schema without a schema", () => {
    const req = { model: "anthropic/x", messages: [{ role: "user", content: "hi" }], response_format: { type: "json_schema" } } as ChatCompletionRequest;
    expect(claudeEmulatedParams(req)).toEqual([]);
  });

  it("rejects tool_choice required or named when no tools are given", () => {
    const base = { model: "anthropic/x", messages: [{ role: "user" as const, content: "hi" }] };
    expect(validateChatCompletionRequest({ ...base, tool_choice: "required" })).toMatch(/tools/);
    expect(validateChatCompletionRequest({ ...base, tool_choice: { type: "function", function: { name: "clock" } } })).toMatch(/tools/);
  });
});
