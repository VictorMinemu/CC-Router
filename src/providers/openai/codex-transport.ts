import { createHash } from "node:crypto";
import type { OpenAIResponsesRequest } from "../../protocol/openai-responses-types.js";
import type { OpenAISubscriptionAccount } from "./token-refresher.js";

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
  return ensureEventStreamContentType(upstream);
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
