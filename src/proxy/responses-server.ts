import express from "express";
import type { Express, Request, Response } from "express";
import { selectRoute } from "../providers/route-selector.js";
import { codexSessionHeaders, forwardOpenAICodexResponse, keySessionId } from "../providers/openai/codex-transport.js";
import type { OpenAIResponsesRequest } from "../protocol/openai-responses-types.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";
import type { ModelRoutingConfig } from "../protocol/model-ref.js";
import type { ModelCatalog } from "../providers/model-catalog.js";
import { readOpenAIUsage, type OpenAIUsage } from "./openai-usage.js";
import { upstreamErrorMessage } from "../protocol/anthropic-compat.js";
import { collectResponsesStream } from "./responses-collect.js";

type ForwardOpenAI = typeof forwardOpenAICodexResponse;

export interface ResponsesRoutesOptions {
  getOpenAIAccount: () => OpenAISubscriptionAccount | null;
  prepareOpenAIAccount?: (account: OpenAISubscriptionAccount) => Promise<boolean>;
  forwardOpenAI?: ForwardOpenAI;
  modelRouting?: ModelRoutingConfig;
  /** When set, unknown model ids are rejected before reaching Codex. */
  catalog?: ModelCatalog;
  onUsage?: (req: Request, details: { accountId: string; model: string; statusCode: number; usage: OpenAIUsage }) => void;
}

type OpenAIErrorType = "invalid_request_error" | "authentication_error" | "permission_error" | "not_found_error" | "rate_limit_error" | "server_error";

/** The OpenAI API error shape. */
function sendError(res: Response, status: number, type: OpenAIErrorType, message: string, code: string | null = null): void {
  res.status(status).json({ error: { message, type, param: null, code } });
}

function errorTypeForStatus(status: number): OpenAIErrorType {
  if (status === 400 || status === 413 || status === 422) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 429) return "rate_limit_error";
  return "server_error";
}

/**
 * Validates the request and normalizes `input`: the Responses API also takes a
 * plain string, meaning one user message.
 */
function normalizeResponsesRequest(value: unknown): OpenAIResponsesRequest | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "Request body must be a JSON object";
  const body = value as Record<string, unknown>;
  if (typeof body["model"] !== "string" || !body["model"].trim()) return "Missing required parameter: 'model'.";
  const input = body["input"];
  if (typeof input === "string") {
    return { ...body, input: [{ role: "user", content: [{ type: "input_text", text: input }] }] } as OpenAIResponsesRequest;
  }
  if (!Array.isArray(input)) return "Missing required parameter: 'input'.";
  return body as unknown as OpenAIResponsesRequest;
}

async function sendUpstreamResponse(upstream: globalThis.Response, res: Response, clientStream: boolean): Promise<void> {
  if (!upstream.ok) {
    // The ChatGPT backend answers errors as {detail} and the transport labels
    // them as a stream; clients expect the OpenAI error object.
    const text = await upstream.text().catch(() => "");
    const retryAfter = upstream.headers.get("retry-after");
    if (retryAfter) res.setHeader("retry-after", retryAfter);
    // A rejected account token is not the client's key: report it as a server error.
    const status = upstream.status === 401 || upstream.status === 403 ? 502 : upstream.status;
    const message = upstreamErrorMessage(text);
    sendError(res, status, errorTypeForStatus(status), `OpenAI returned HTTP ${upstream.status}${message ? `: ${message}` : ""}`);
    return;
  }

  const contentType = upstream.headers.get("content-type");
  if (!clientStream && contentType?.includes("text/event-stream")) {
    const collected = collectResponsesStream(await upstream.text());
    if (collected.ok) res.status(200).json(collected.response);
    else sendError(res, collected.status, collected.type, collected.message, collected.code);
    return;
  }
  if (contentType) res.setHeader("content-type", contentType);

  res.status(upstream.status);
  if (!upstream.body) {
    res.end();
    return;
  }

  if (contentType?.includes("text/event-stream")) {
    res.setHeader("cache-control", "no-cache");
    res.flushHeaders?.();
  }

  const reader = upstream.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) res.write(Buffer.from(value));
    }
  } finally {
    res.end();
  }
}

export function mountResponsesRoutes(app: Express, opts: ResponsesRoutesOptions): void {
  const forwardOpenAI = opts.forwardOpenAI ?? forwardOpenAICodexResponse;
  const prepareOpenAIAccount = opts.prepareOpenAIAccount ?? (async () => true);

  app.post("/v1/responses", express.json({ limit: "10mb" }), async (req: Request, res: Response) => {
    const request = normalizeResponsesRequest(req.body);
    if (typeof request === "string") {
      sendError(res, 400, "invalid_request_error", request);
      return;
    }

    const route = selectRoute(request.model, opts.modelRouting);
    if (opts.catalog) {
      const resolved = await opts.catalog.resolve(request.model);
      if (!resolved.ok) {
        sendError(res, resolved.status, resolved.status === 404 ? "not_found_error" : "invalid_request_error", resolved.message, resolved.code);
        return;
      }
      route.provider = resolved.provider;
      route.upstreamModel = resolved.upstreamModel;
    }
    if (route.provider !== "openai_subscription") {
      sendError(res, 400, "invalid_request_error",
        `The model "${request.model}" is a Claude model. /v1/responses serves OpenAI models; use /v1/messages or /v1/chat/completions for Claude.`,
        "unsupported_model");
      return;
    }

    const account = opts.getOpenAIAccount();
    if (!account) {
      sendError(res, 503, "server_error", "No OpenAI subscription account is available. Add one with: cc-router accounts login-openai", "no_accounts");
      return;
    }

    const ready = await prepareOpenAIAccount(account);
    if (!ready) {
      sendError(res, 502, "server_error", account.lastError ?? `OpenAI account "${account.id}" could not refresh its token`, "account_needs_login");
      return;
    }

    const body: OpenAIResponsesRequest = {
      ...request,
      model: route.upstreamModel,
    };
    const upstream = await forwardOpenAI({
      account,
      body,
      stream: body.stream === true,
      headers: codexSessionHeaders(req.headers, (request as { prompt_cache_key?: unknown }).prompt_cache_key, keySessionId(req._ccKeyId)),
    });
    const usage = readOpenAIUsage(upstream.clone());
    await sendUpstreamResponse(upstream, res, body.stream === true);
    opts.onUsage?.(req, { accountId: account.id, model: route.upstreamModel, statusCode: upstream.status, usage: await usage });
  });
}
