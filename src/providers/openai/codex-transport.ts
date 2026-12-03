import { createHash } from "node:crypto";
import type { OpenAIResponsesRequest } from "../../protocol/openai-responses-types.js";
import type { CodexUsageLimits, CodexUsageWindow, OpenAISubscriptionAccount } from "./token-refresher.js";

const CODEX_RESPONSES_ENDPOINT = "https://chatgpt.com/backend-api/codex/responses";
const DEFAULT_CODEX_INSTRUCTIONS = "You are a concise coding assistant.";

export interface ForwardOpenAICodexResponseOptions {
  account: OpenAISubscriptionAccount;
  body: OpenAIResponsesRequest;
  stream: boolean;
  headers?: Record<string, string>;
}

export async function forwardOpenAICodexResponse(
  opts: ForwardOpenAICodexResponseOptions,
): Promise<Response> {
  const body = toCodexBackendRequest(opts.body);
  const upstream = await fetch(CODEX_RESPONSES_ENDPOINT, {
    method: "POST",
    headers: {
      authorization: `Bearer ${opts.account.accessToken}`,
      "content-type": "application/json",
      accept: "text/event-stream",
      ...opts.headers,
    },
    body: JSON.stringify(body),
  });
  const limits = readCodexUsageLimits(upstream.headers);
  if (limits) opts.account.usageLimits = limits;
  return ensureEventStreamContentType(upstream);
}

function usageWindow(headers: Headers, name: "primary" | "secondary", nowSeconds: number): CodexUsageWindow | null {
  const minutes = Number(headers.get(`x-codex-${name}-window-minutes`));
  const reportedUsed = headers.get(`x-codex-${name}-used-percent`);
  const used = Number(reportedUsed);
  if (!reportedUsed?.trim() || !Number.isFinite(used) || !Number.isFinite(minutes) || minutes <= 0) return null;
  const resetAt = Number(headers.get(`x-codex-${name}-reset-at`));
  const resetAfter = Number(headers.get(`x-codex-${name}-reset-after-seconds`));
  return {
    usedPercent: Math.max(0, Math.min(100, used)),
    windowMinutes: minutes,
    resetAt: Number.isFinite(resetAt) && resetAt > 0
      ? resetAt
      : Number.isFinite(resetAfter) && resetAfter > 0 ? nowSeconds + resetAfter : 0,
  };
}

/** The ChatGPT backend reports subscription usage in x-codex-* headers on every response. */
export function readCodexUsageLimits(headers: Headers, now = Date.now()): CodexUsageLimits | null {
  const nowSeconds = Math.floor(now / 1000);
  const primary = usageWindow(headers, "primary", nowSeconds);
  const secondary = usageWindow(headers, "secondary", nowSeconds);
  if (!primary && !secondary) return null;
  return { plan: headers.get("x-codex-plan-type") ?? "", primary, secondary, lastUpdated: now };
}

export function toCodexBackendRequest(body: OpenAIResponsesRequest): OpenAIResponsesRequest & {
  instructions: string;
  store: false;
  stream: true;
} {
  return {
    ...body,
    instructions: body.instructions?.trim() || DEFAULT_CODEX_INSTRUCTIONS,
    store: false,
    stream: true,
  };
}

function ensureEventStreamContentType(upstream: Response): Response {
  const contentType = upstream.headers.get("content-type");
  if (contentType?.includes("text/event-stream")) return upstream;

  const headers = new Headers(upstream.headers);
  headers.set("content-type", "text/event-stream");
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

const SESSION_ID = /^[\w.:-]{1,128}$/;

/** A stable session id per proxy key, for clients that send none. */
export function keySessionId(keyId: string | null | undefined): string {
  return createHash("sha256").update(keyId ?? "cc-router-legacy").digest("hex").slice(0, 36);
}

/**
 * The ChatGPT backend keeps a session on one host, where its prompt cache
 * lives: without a session id, consecutive turns rarely hit the cache. Codex
 * sends `session-id`; Claude Code sends `x-claude-code-session-id`. The first
 * valid id among the client's headers and the fallbacks is used.
 */
export function codexSessionHeaders(headers: Record<string, unknown>, ...fallbacks: Array<unknown>): Record<string, string> {
  const candidates = [headers["session-id"], headers["session_id"], headers["x-claude-code-session-id"], ...fallbacks];
  for (const candidate of candidates) {
    const value = Array.isArray(candidate) ? candidate[0] : candidate;
    if (typeof value === "string" && SESSION_ID.test(value)) return { "session-id": value };
  }
  return {};
}
