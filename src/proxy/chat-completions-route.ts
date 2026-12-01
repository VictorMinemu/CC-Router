import { createHash, randomUUID } from "crypto";
import express, { type Express, type Request, type Response } from "express";
import { forwardOpenAICodexResponse } from "../providers/openai/codex-transport.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";
import { selectRoute } from "../providers/route-selector.js";
import {
  anthropicToChat,
  chatToAnthropic,
  chatToResponses,
  claudeEmulatedParams,
  responsesToChat,
  validateChatCompletionRequest,
} from "../protocol/chat-completions.js";
import type { ChatCompletionRequest } from "../protocol/chat-completions-types.js";
import type { ModelRoutingConfig } from "../protocol/model-ref.js";
import type { OpenAIUsage } from "./openai-usage.js";
import type { Account } from "./types.js";
import { parseSseJsonEvents } from "./sse-events.js";
import { ProviderStreamError } from "./provider-stream-error.js";

type Provider = "anthropic" | "openai";
type FinishReason = "stop" | "tool_calls" | "length" | "content_filter";
type ForwardArgs = { body: unknown; headers: Record<string, string>; account: unknown; stream: boolean };
type Forward = (args: ForwardArgs) => Promise<globalThis.Response>;

export interface AnthropicStatusDetails {
  retryAfterSeconds?: number;
  headers: Record<string, string>;
}

export interface ChatCompletionsOptions {
  getAnthropicAccount: () => Account | null;
  getOpenAIAccount: () => OpenAISubscriptionAccount | null;
  prepareAnthropicAccount?: (account: Account) => Promise<boolean>;
  prepareOpenAIAccount?: (account: OpenAISubscriptionAccount) => Promise<boolean>;
  forwardAnthropic?: Forward;
  forwardOpenAI?: Forward;
  modelRouting?: ModelRoutingConfig;
  onUsage?: (req: Request, details: { accountId: string; model: string; statusCode: number; usage: OpenAIUsage }) => void;
  /**
   * Every Anthropic response status, so the account pool can apply the same
   * cooldown / refresh / rate-limit tracking as the proxied /v1/messages path.
   */
  onAnthropicStatus?: (account: Account, status: number, details: AnthropicStatusDetails) => void;
}

const defaultAnthropic: Forward = ({ body, headers }) =>
  fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify(body) });
const defaultOpenAI: Forward = ({ body, account, stream, headers }) =>
  forwardOpenAICodexResponse({ body: body as never, account: account as OpenAISubscriptionAccount, stream, headers });

export function mountChatCompletionsRoute(app: Express, opts: ChatCompletionsOptions): void {
  app.post("/v1/chat/completions", express.json({ limit: "50mb" }), async (req, res) => {
    try {
      const request = req.body as ChatCompletionRequest;
      const validation = validateChatCompletionRequest(request);
      if (validation) return openAIError(res, 400, validation, "invalid_request_error", "invalid_request");
      const route = selectRoute(request.model, opts.modelRouting);
      const sessionId = sessionIdFor(req._ccKeyId);

      if (route.provider === "anthropic_subscription") {
        const account = opts.getAnthropicAccount();
        if (!account) return noAccounts(res, "Anthropic");
        if (opts.prepareAnthropicAccount && !await opts.prepareAnthropicAccount(account)) {
          return openAIError(res, 401, "Anthropic token refresh failed", "authentication_error", "authentication_error");
        }
        const body = chatToAnthropic(request, opts.modelRouting);
        body.metadata = { user_id: `cc-router-${sessionId}` };
        const emulated = claudeEmulatedParams(request);
        if (emulated.length) res.setHeader("x-cc-router-emulated-params", emulated.join(","));
        const upstream = await (opts.forwardAnthropic ?? defaultAnthropic)({
          body, headers: claudeHeaders(account.tokens.accessToken, sessionId), account, stream: request.stream === true,
        });
        opts.onAnthropicStatus?.(account, upstream.status, anthropicStatusDetails(upstream));
        await finish(upstream, req, res, request, account.id, body.model ?? route.upstreamModel, "anthropic", opts);
      } else {
        const account = opts.getOpenAIAccount();
        if (!account) return noAccounts(res, "OpenAI");
        if (opts.prepareOpenAIAccount && !await opts.prepareOpenAIAccount(account)) {
          return openAIError(res, 401, "OpenAI token refresh failed", "authentication_error", "authentication_error");
        }
        // The Codex backend rejects these with 400 (spike §4): drop and declare.
        const ignored = ["temperature", "top_p"].filter(p => request[p as "temperature" | "top_p"] !== undefined);
        if (ignored.length) res.setHeader("x-cc-router-ignored-params", ignored.join(","));
        const body = chatToResponses(request, opts.modelRouting);
        const upstream = await (opts.forwardOpenAI ?? defaultOpenAI)({
          body, headers: codexHeaders(account, sessionId), account, stream: request.stream === true,
        });
        await finish(upstream, req, res, request, account.id, body.model, "openai", opts);
      }
    } catch (error) {
      if (!res.headersSent) openAIError(res, 502, (error as Error).message, "upstream_error", "upstream_error");
      else endStreamWithError(res, (error as Error).message);
    }
  });
}

async function finish(
  upstream: globalThis.Response, req: Request, res: Response, request: ChatCompletionRequest,
  accountId: string, upstreamModel: string, provider: Provider, opts: ChatCompletionsOptions,
): Promise<void> {
  const report = (statusCode: number, usage: OpenAIUsage) =>
    opts.onUsage?.(req, { accountId, model: upstreamModel, statusCode, usage });

  if (!upstream.ok) {
    const type = upstream.status === 429 ? "rate_limit_error" : "upstream_error";
    openAIError(res, upstream.status, await upstreamMessage(upstream), type, "upstream_error");
    report(upstream.status, emptyUsage());
    return;
  }

  if (request.stream) {
    try {
      const usage = await streamAsChat(upstream, res, request.model, provider, request.stream_options?.include_usage === true);
      report(upstream.status, usage);
    } catch (error) {
      report(502, error instanceof ProviderStreamError ? error.usage : emptyUsage());
      throw error;
    }
    return;
  }

  const body = provider === "anthropic" ? await upstream.json() : await collectCodex(upstream);
  const result = provider === "anthropic" ? anthropicToChat(body) : responsesToChat(body);
  result.model = request.model;
  res.json(result);
  const usage: OpenAIUsage = { inputTokens: result.usage.prompt_tokens, outputTokens: result.usage.completion_tokens };
  if (provider === "anthropic") Object.assign(usage, anthropicCacheUsage((body as any).usage));
  report(upstream.status, usage);
}

function anthropicCacheUsage(usage: Record<string, number> | undefined): Pick<OpenAIUsage, "cacheReadTokens" | "cacheCreationTokens"> {
  return {
    cacheReadTokens: usage?.["cache_read_input_tokens"] ?? 0,
    cacheCreationTokens: usage?.["cache_creation_input_tokens"] ?? 0,
  };
}

/**
 * Maps provider content-block / output-item positions to OpenAI tool-call
 * indexes, which must start at 0 and count only tool calls.
 */
class ToolCallIndexer {
  private readonly byUpstream = new Map<number, number>();

  start(upstreamIndex: number): number {
    const index = this.byUpstream.size;
    this.byUpstream.set(upstreamIndex, index);
    return index;
  }

  lookup(upstreamIndex: number): number | undefined {
    return this.byUpstream.get(upstreamIndex);
  }

  get seen(): boolean {
    return this.byUpstream.size > 0;
  }
}

async function streamAsChat(
  upstream: globalThis.Response, res: Response, model: string, provider: Provider, includeUsage: boolean,
): Promise<OpenAIUsage> {
  if (!upstream.body) throw new Error("Upstream response has no body");
  res.status(upstream.status);
  res.setHeader("content-type", "text/event-stream; charset=utf-8");
  res.setHeader("cache-control", "no-cache");
  res.setHeader("connection", "keep-alive");
  res.flushHeaders();

  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const usage: OpenAIUsage = provider === "anthropic"
    ? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
    : emptyUsage();
  const tools = new ToolCallIndexer();
  let finishReason: FinishReason = "stop";
  let completed = false;

  const emit = (delta: Record<string, unknown>, finishValue: string | null = null, finalUsage?: OpenAIUsage) => {
    const chunk: Record<string, unknown> = { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finishValue }] };
    if (finalUsage) {
      chunk.usage = { prompt_tokens: finalUsage.inputTokens, completion_tokens: finalUsage.outputTokens, total_tokens: finalUsage.inputTokens + finalUsage.outputTokens };
    }
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };
  const emitToolStart = (index: number, callId: string, name: string, args: string) =>
    emit({ tool_calls: [{ index, id: callId, type: "function", function: { name, arguments: args } }] });
  const emitToolArgs = (upstreamIndex: number, args: string) => {
    const index = tools.lookup(upstreamIndex);
    if (index !== undefined) emit({ tool_calls: [{ index, function: { arguments: args } }] });
  };

  const handleAnthropic = (event: any) => {
    switch (event.type) {
      case "message_start": {
        const u = event.message?.usage ?? {};
        usage.inputTokens = u.input_tokens ?? usage.inputTokens;
        usage.outputTokens = u.output_tokens ?? usage.outputTokens;
        usage.cacheReadTokens = u.cache_read_input_tokens ?? usage.cacheReadTokens;
        usage.cacheCreationTokens = u.cache_creation_input_tokens ?? usage.cacheCreationTokens;
        break;
      }
      case "message_delta":
        usage.outputTokens = event.usage?.output_tokens ?? usage.outputTokens;
        if (event.delta?.stop_reason === "max_tokens") finishReason = "length";
        else if (event.delta?.stop_reason === "refusal") finishReason = "content_filter";
        break;
      case "content_block_start":
        if (event.content_block?.type === "tool_use") {
          emitToolStart(tools.start(event.index ?? 0), event.content_block.id, event.content_block.name, "");
        }
        break;
      case "content_block_delta":
        if (event.delta?.type === "text_delta") emit({ content: event.delta.text });
        else if (event.delta?.type === "input_json_delta") emitToolArgs(event.index ?? 0, event.delta.partial_json ?? "");
        break;
      case "message_stop":
        completed = true;
        break;
      case "error":
        throw new ProviderStreamError(event.error?.message ?? "Anthropic stream failed", usage);
    }
  };

  const handleOpenAI = (event: any) => {
    switch (event.type) {
      case "response.output_text.delta":
        emit({ content: event.delta });
        break;
      case "response.output_item.added":
        if (event.item?.type === "function_call") {
          emitToolStart(tools.start(event.output_index ?? 0), event.item.call_id, event.item.name, event.item.arguments ?? "");
        }
        break;
      case "response.function_call_arguments.delta":
        emitToolArgs(event.output_index ?? 0, event.delta ?? "");
        break;
      case "response.completed":
      case "response.incomplete":
        completed = true;
        usage.inputTokens = event.response?.usage?.input_tokens ?? usage.inputTokens;
        usage.outputTokens = event.response?.usage?.output_tokens ?? usage.outputTokens;
        if (event.type === "response.incomplete" || event.response?.status === "incomplete") {
          finishReason = event.response?.incomplete_details?.reason === "content_filter" ? "content_filter" : "length";
        }
        break;
      case "error":
      case "response.failed":
        throw new ProviderStreamError(event.error?.message ?? event.response?.error?.message ?? "OpenAI stream failed", usage);
    }
  };

  emit({ role: "assistant", content: "" });
  try {
    for await (const event of parseSseJsonEvents(upstream.body)) {
      if (provider === "anthropic") handleAnthropic(event);
      else handleOpenAI(event);
    }
  } catch (error) {
    throw error instanceof ProviderStreamError ? error : new ProviderStreamError((error as Error).message, usage);
  }
  if (!completed) throw new ProviderStreamError(`${provider} stream ended before completion`, usage);
  if (tools.seen && finishReason === "stop") finishReason = "tool_calls";

  emit({}, finishReason);
  if (includeUsage) emit({}, null, usage);
  res.write("data: [DONE]\n\n");
  res.end();
  return usage;
}

async function collectCodex(response: globalThis.Response): Promise<any> {
  if (!response.body) throw new Error("Codex response has no body");
  for await (const event of parseSseJsonEvents(response.body)) {
    if (event.type === "response.completed" || event.type === "response.incomplete") return event.response;
    if (event.type === "response.failed" || event.type === "error") {
      throw new Error(event.error?.message ?? event.response?.error?.message ?? "Codex request failed");
    }
  }
  throw new Error("Codex stream ended without response.completed");
}

function anthropicStatusDetails(upstream: globalThis.Response): AnthropicStatusDetails {
  const headers: Record<string, string> = {};
  upstream.headers.forEach((value, key) => { headers[key] = value; });
  const retryAfter = Number(upstream.headers.get("retry-after"));
  return { headers, ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}) };
}

function claudeHeaders(token: string, sessionId: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
    "x-app": "cli",
    "x-claude-code-session-id": sessionId,
    "user-agent": "claude-cli/2.1.332 (external, sdk-cli)",
    "anthropic-dangerous-direct-browser-access": "true",
  };
}

function codexHeaders(account: OpenAISubscriptionAccount, sessionId: string): Record<string, string> {
  const accountId = chatGptAccountId(account.accessToken);
  return {
    authorization: `Bearer ${account.accessToken}`,
    "content-type": "application/json",
    accept: "text/event-stream",
    originator: "codex_exec",
    "user-agent": "codex_exec/0.172.0",
    version: "0.172.0",
    "openai-beta": "responses_websockets=2026-02-06",
    session_id: sessionId,
    ...(accountId ? { "chatgpt-account-id": accountId } : {}),
  };
}

function sessionIdFor(keyId: string | null | undefined): string {
  return createHash("sha256").update(keyId ?? "cc-router-legacy").digest("hex").slice(0, 36);
}

function chatGptAccountId(token: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as Record<string, any>;
    return payload["https://api.openai.com/auth"]?.chatgpt_account_id;
  } catch {
    return undefined;
  }
}

function openAIError(res: Response, status: number, message: string, type: string, code: string): void {
  res.status(status).json({ error: { message, type, param: null, code } });
}

function noAccounts(res: Response, provider: string): void {
  openAIError(res, 503, `No ${provider} subscription accounts configured`, "service_unavailable", "no_accounts");
}

async function upstreamMessage(response: globalThis.Response): Promise<string> {
  const text = await response.text();
  try {
    const body = JSON.parse(text);
    return body.error?.message ?? body.message ?? `Upstream returned ${response.status}`;
  } catch {
    return text.slice(0, 500) || `Upstream returned ${response.status}`;
  }
}

function emptyUsage(): OpenAIUsage {
  return { inputTokens: 0, outputTokens: 0 };
}

function endStreamWithError(res: Response, message: string): void {
  res.write(`data: ${JSON.stringify({ error: { message, type: "upstream_error", param: null, code: "upstream_error" } })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}
