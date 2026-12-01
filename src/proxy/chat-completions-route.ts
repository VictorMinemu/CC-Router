import { createHash, randomUUID } from "crypto";
import express, { type Express, type Request, type Response } from "express";
import { forwardOpenAICodexResponse } from "../providers/openai/codex-transport.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";
import type { ModelCatalog } from "../providers/model-catalog.js";
import { selectRoute } from "../providers/route-selector.js";
import {
  anthropicToChat,
  anthropicUsage,
  chatToAnthropic,
  chatToResponses,
  claudeEmulatedParams,
  droppedParams,
  emulatedStopSequences,
  imageOutput,
  wantsImageOutput,
  PROVIDER_NAMES,
  responsesToChat,
  responsesUsage,
  validateChatCompletionRequest,
} from "../protocol/chat-completions.js";
import type { ChatCompletionRequest, ChatUsage } from "../protocol/chat-completions-types.js";
import type { ModelRoutingConfig } from "../protocol/model-ref.js";
import {
  ANTHROPIC_REASONING_FORMAT,
  claudeBudgetFallback,
  isAdaptiveUnsupported,
  OPENAI_REASONING_FORMAT,
  reasoningPlan,
} from "../protocol/reasoning.js";
import { StopMatcher, truncateAtStop } from "../protocol/stop-matcher.js";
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
  /**
   * Live provider catalog. When set, model ids are resolved and checked
   * against it, and unknown ones are rejected before reaching a provider.
   */
  catalog?: ModelCatalog;
  onUsage?: (req: Request, details: { accountId: string; model: string; statusCode: number; usage: OpenAIUsage }) => void;
  /**
   * Every Anthropic response status, so the account pool can apply the same
   * cooldown / refresh / rate-limit tracking as the proxied /v1/messages path.
   */
  onAnthropicStatus?: (account: Account, status: number, details: AnthropicStatusDetails) => void;
}

/** Everything the response side needs to know about one request. */
interface Exchange {
  req: Request;
  res: Response;
  request: ChatCompletionRequest;
  provider: Provider;
  accountId: string;
  upstreamModel: string;
  /** Stop sequences the gateway applies itself. */
  stops: string[];
  hideReasoning: boolean;
  opts: ChatCompletionsOptions;
}

const defaultAnthropic: Forward = ({ body, headers }) =>
  fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify(body) });
const defaultOpenAI: Forward = ({ body, account, stream, headers }) =>
  forwardOpenAICodexResponse({ body: body as never, account: account as OpenAISubscriptionAccount, stream, headers });

export function mountChatCompletionsRoute(app: Express, opts: ChatCompletionsOptions): void {
  app.post("/v1/chat/completions", express.json({ limit: "50mb" }), async (req, res) => {
    let request = req.body as ChatCompletionRequest;
    let provider: Provider = "anthropic";
    try {
      if (opts.catalog && request && typeof request.model === "string") {
        const resolved = await opts.catalog.resolve(request.model);
        if (!resolved.ok) {
          return openAIError(res, resolved.status, resolved.message, "invalid_request_error", {
            reason: resolved.code,
            ...(resolved.suggestions.length ? { suggestions: resolved.suggestions } : {}),
          });
        }
        request = { ...request, model: resolved.publicId };
      }
      const validation = validateChatCompletionRequest(request);
      if (validation) return openAIError(res, 400, validation, "invalid_request_error");
      const route = selectRoute(request.model, opts.modelRouting);
      provider = route.provider === "anthropic_subscription" ? "anthropic" : "openai";
      const sessionId = sessionIdFor(req._ccKeyId);
      const hideReasoning = reasoningPlan(request)?.exclude === true;
      declare(res, "x-cc-router-ignored-params", droppedParams(request, provider));

      if (provider === "anthropic") {
        const account = opts.getAnthropicAccount();
        if (!account) return noAccounts(res, "Anthropic");
        if (opts.prepareAnthropicAccount && !await opts.prepareAnthropicAccount(account)) {
          return openAIError(res, 401, "Anthropic token refresh failed", "authentication_error");
        }
        declare(res, "x-cc-router-emulated-params", claudeEmulatedParams(request));
        let body = chatToAnthropic(request, opts.modelRouting);
        body.metadata = { user_id: `cc-router-${sessionId}` };
        const send = async () => {
          const upstream = await (opts.forwardAnthropic ?? defaultAnthropic)({
            body, headers: claudeHeaders(account.tokens.accessToken, sessionId), account, stream: request.stream === true,
          });
          opts.onAnthropicStatus?.(account, upstream.status, anthropicStatusDetails(upstream));
          return upstream;
        };
        let upstream = await send();
        if (body.thinking?.["type"] === "adaptive" && upstream.status === 400) {
          // Older models only take budgeted thinking.
          const text = await upstream.text();
          if (isAdaptiveUnsupported(upstream.status, text)) {
            body = claudeBudgetFallback(body, request.max_completion_tokens ?? request.max_tokens);
            upstream = await send();
          } else {
            upstream = new Response(text, { status: upstream.status, headers: upstream.headers });
          }
        }
        await finish(upstream, {
          req, res, request, provider, accountId: account.id, upstreamModel: body.model ?? route.upstreamModel,
          stops: emulatedStopSequences(request, "anthropic"), hideReasoning, opts,
        });
      } else {
        const account = opts.getOpenAIAccount();
        if (!account) return noAccounts(res, "OpenAI");
        if (opts.prepareOpenAIAccount && !await opts.prepareOpenAIAccount(account)) {
          return openAIError(res, 401, "OpenAI token refresh failed", "authentication_error");
        }
        const stops = emulatedStopSequences(request, "openai");
        declare(res, "x-cc-router-emulated-params", stops.length ? ["stop"] : []);
        const imageDriver = opts.catalog && wantsImageOutput(request) ? await opts.catalog.imageDriverModel() : undefined;
        const body = chatToResponses(request, opts.modelRouting, imageDriver);
        const upstream = await (opts.forwardOpenAI ?? defaultOpenAI)({
          body, headers: codexHeaders(account, sessionId), account, stream: request.stream === true,
        });
        await finish(upstream, { req, res, request, provider, accountId: account.id, upstreamModel: body.model, stops, hideReasoning, opts });
      }
    } catch (error) {
      const message = (error as Error).message;
      if (!res.headersSent) openAIError(res, 502, message, "upstream_error", { provider_name: PROVIDER_NAMES[provider] });
      else if (!res.writableEnded) endStreamWithError(res, message, request?.model ?? "", provider);
    }
  });
}

function declare(res: Response, header: string, params: string[]): void {
  if (params.length) res.setHeader(header, params.join(","));
}

async function finish(upstream: globalThis.Response, ex: Exchange): Promise<void> {
  const report = (statusCode: number, usage: OpenAIUsage) =>
    ex.opts.onUsage?.(ex.req, { accountId: ex.accountId, model: ex.upstreamModel, statusCode, usage });

  if (!upstream.ok) {
    const type = upstream.status === 429 ? "rate_limit_error" : "upstream_error";
    openAIError(ex.res, upstream.status, await upstreamMessage(upstream), type, { provider_name: PROVIDER_NAMES[ex.provider] });
    report(upstream.status, emptyUsage());
    return;
  }

  if (ex.request.stream) {
    try {
      report(upstream.status, await streamAsChat(upstream, ex));
    } catch (error) {
      report(502, error instanceof ProviderStreamError ? error.usage : emptyUsage());
      throw error;
    }
    return;
  }

  const options = { hideReasoning: ex.hideReasoning };
  const body = ex.provider === "anthropic" ? await upstream.json() : await collectCodex(upstream);
  const result = ex.provider === "anthropic" ? anthropicToChat(body, options) : responsesToChat(body, options);
  result.model = ex.request.model;
  const choice = result.choices[0];
  if (ex.stops.length && typeof choice.message.content === "string") {
    const cut = truncateAtStop(choice.message.content, ex.stops);
    if (cut.stopped) {
      // Generation ends at the stop sequence: nothing after it is returned.
      choice.message = { role: "assistant", content: cut.text || null };
      choice.finish_reason = "stop";
    }
  }
  ex.res.json(result);
  report(upstream.status, internalUsage(ex.provider, (body as any).usage));
}

/** Usage for quotas: Claude cache tokens are counted separately from input. */
function internalUsage(provider: Provider, usage: any): OpenAIUsage {
  if (provider === "openai") return { inputTokens: usage?.input_tokens ?? 0, outputTokens: usage?.output_tokens ?? 0 };
  return {
    inputTokens: usage?.input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
    cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
    cacheCreationTokens: usage?.cache_creation_input_tokens ?? 0,
  };
}

/**
 * Maps provider content-block / output-item positions to OpenAI tool-call
 * indexes, which must start at 0 and count only tool calls.
 */
class ToolCallIndexer {
  private readonly byUpstream = new Map<number | string, number>();

  start(upstreamIndex: number | string): number {
    const index = this.byUpstream.size;
    this.byUpstream.set(upstreamIndex, index);
    return index;
  }

  lookup(upstreamIndex: number | string): number | undefined {
    return this.byUpstream.get(upstreamIndex);
  }

  index(upstreamIndex: number | string): number {
    return this.lookup(upstreamIndex) ?? this.start(upstreamIndex);
  }

  get seen(): boolean {
    return this.byUpstream.size > 0;
  }
}

async function streamAsChat(upstream: globalThis.Response, ex: Exchange): Promise<OpenAIUsage> {
  if (!upstream.body) throw new Error("Upstream response has no body");
  const { res, request, provider } = ex;
  res.status(upstream.status);
  res.setHeader("content-type", "text/event-stream; charset=utf-8");
  res.setHeader("cache-control", "no-cache");
  res.setHeader("connection", "keep-alive");
  res.flushHeaders();

  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const providerName = PROVIDER_NAMES[provider];
  const includeUsage = request.stream_options?.include_usage === true || request.usage?.include === true;
  const tools = new ToolCallIndexer();
  const reasoningIndexes = new ToolCallIndexer();
  const stopMatcher = ex.stops.length ? new StopMatcher(ex.stops) : null;
  let rawUsage: any = {};
  let finishReason: FinishReason = "stop";
  let nativeFinish: string | null = null;
  let completed = false;
  let clientDone = false;

  const write = (chunk: Record<string, unknown>) => {
    if (!clientDone) res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: request.model, provider: providerName, ...chunk })}\n\n`);
  };
  const emit = (delta: Record<string, unknown>) => {
    if (!stopMatcher?.stopped) write({ choices: [{ index: 0, delta, finish_reason: null, native_finish_reason: null }] });
  };
  const usageSoFar = (): OpenAIUsage => internalUsage(provider, rawUsage);
  const publicUsage = (): ChatUsage => provider === "anthropic" ? anthropicUsage(rawUsage) : responsesUsage(rawUsage);
  const end = (reason: FinishReason) => {
    write({ choices: [{ index: 0, delta: {}, finish_reason: reason, native_finish_reason: nativeFinish }] });
    if (includeUsage) write({ choices: [], usage: publicUsage() });
    if (!clientDone) {
      res.write("data: [DONE]\n\n");
      res.end();
      clientDone = true;
    }
  };

  const emitText = (text: string) => {
    if (!stopMatcher) return emit({ content: text });
    if (stopMatcher.stopped) return;
    const ready = stopMatcher.push(text);
    if (ready) write({ choices: [{ index: 0, delta: { content: ready }, finish_reason: null, native_finish_reason: null }] });
    // The rest of the generation is still read for usage, but the client is
    // done unless it asked for the usage chunk.
    if (stopMatcher.stopped && !includeUsage) end("stop");
  };
  const flushText = () => {
    const rest = stopMatcher?.flush();
    if (rest) emit({ content: rest });
  };
  const emitToolStart = (index: number, callId: string, name: string, args: string) => {
    flushText();
    emit({ tool_calls: [{ index, id: callId, type: "function", function: { name, arguments: args } }] });
  };
  const emitToolArgs = (upstreamIndex: number, args: string) => {
    const index = tools.lookup(upstreamIndex);
    if (index !== undefined) emit({ tool_calls: [{ index, function: { arguments: args } }] });
  };
  const emitReasoning = (text: string | null, detail: Record<string, unknown>) => {
    if (ex.hideReasoning) return;
    emit({ ...(text ? { reasoning: text } : {}), reasoning_details: [detail] });
  };

  const handleAnthropic = (event: any) => {
    switch (event.type) {
      case "message_start":
        rawUsage = { ...rawUsage, ...event.message?.usage };
        break;
      case "message_delta":
        rawUsage = { ...rawUsage, ...event.usage };
        if (event.delta?.stop_reason) nativeFinish = event.delta.stop_reason;
        if (event.delta?.stop_reason === "max_tokens") finishReason = "length";
        else if (event.delta?.stop_reason === "refusal") finishReason = "content_filter";
        break;
      case "content_block_start": {
        const block = event.content_block;
        if (block?.type === "tool_use") emitToolStart(tools.start(event.index ?? 0), block.id, block.name, "");
        else if (block?.type === "redacted_thinking") {
          emitReasoning(null, { type: "reasoning.encrypted", data: block.data, format: ANTHROPIC_REASONING_FORMAT, index: reasoningIndexes.index(event.index ?? 0) });
        }
        break;
      }
      case "content_block_delta": {
        const delta = event.delta;
        const at = event.index ?? 0;
        if (delta?.type === "text_delta") emitText(delta.text);
        else if (delta?.type === "input_json_delta") emitToolArgs(at, delta.partial_json ?? "");
        else if (delta?.type === "thinking_delta") {
          emitReasoning(delta.thinking, { type: "reasoning.text", text: delta.thinking, format: ANTHROPIC_REASONING_FORMAT, index: reasoningIndexes.index(at) });
        } else if (delta?.type === "signature_delta") {
          emitReasoning(null, { type: "reasoning.text", text: "", signature: delta.signature, format: ANTHROPIC_REASONING_FORMAT, index: reasoningIndexes.index(at) });
        }
        break;
      }
      case "message_stop":
        completed = true;
        break;
      case "error":
        throw new ProviderStreamError(event.error?.message ?? "Anthropic stream failed", usageSoFar());
    }
  };

  const handleOpenAI = (event: any) => {
    switch (event.type) {
      case "response.output_text.delta":
        emitText(event.delta ?? "");
        break;
      case "response.reasoning_summary_text.delta": {
        const key = `${event.item_id ?? event.output_index}:${event.summary_index ?? 0}`;
        emitReasoning(event.delta, { type: "reasoning.summary", summary: event.delta, format: OPENAI_REASONING_FORMAT, index: reasoningIndexes.index(key), id: event.item_id ?? null });
        break;
      }
      case "response.output_item.added":
        if (event.item?.type === "function_call") {
          emitToolStart(tools.start(event.output_index ?? 0), event.item.call_id, event.item.name, event.item.arguments ?? "");
        }
        break;
      case "response.output_item.done": {
        const item = event.item;
        if (item?.type === "image_generation_call" && item.result) {
          flushText();
          emit({ images: [imageOutput(item)] });
        } else if (item?.type === "reasoning" && item.encrypted_content) {
          emitReasoning(null, { type: "reasoning.encrypted", data: item.encrypted_content, format: OPENAI_REASONING_FORMAT, index: reasoningIndexes.index(`enc:${item.id ?? event.output_index}`), id: item.id ?? null });
        }
        break;
      }
      case "response.function_call_arguments.delta":
        emitToolArgs(event.output_index ?? 0, event.delta ?? "");
        break;
      case "response.completed":
      case "response.incomplete":
        completed = true;
        rawUsage = event.response?.usage ?? rawUsage;
        nativeFinish = event.response?.status === "incomplete"
          ? event.response?.incomplete_details?.reason ?? "incomplete"
          : event.response?.status ?? "completed";
        if (event.type === "response.incomplete" || event.response?.status === "incomplete") {
          finishReason = event.response?.incomplete_details?.reason === "content_filter" ? "content_filter" : "length";
        }
        break;
      case "error":
      case "response.failed":
        throw new ProviderStreamError(event.error?.message ?? event.response?.error?.message ?? "OpenAI stream failed", usageSoFar());
    }
  };

  emit({ role: "assistant", content: "" });
  try {
    for await (const event of parseSseJsonEvents(upstream.body)) {
      if (provider === "anthropic") handleAnthropic(event);
      else handleOpenAI(event);
    }
  } catch (error) {
    throw error instanceof ProviderStreamError ? error : new ProviderStreamError((error as Error).message, usageSoFar());
  }
  if (!completed) throw new ProviderStreamError(`${provider} stream ended before completion`, usageSoFar());

  if (stopMatcher?.stopped) finishReason = "stop";
  else {
    flushText();
    if (tools.seen && finishReason === "stop") finishReason = "tool_calls";
  }
  end(finishReason);
  return usageSoFar();
}

/**
 * The Codex backend's terminal event sometimes carries an empty `output`; the
 * items then only arrive as output_item.done events, so they are kept here.
 */
async function collectCodex(response: globalThis.Response): Promise<any> {
  if (!response.body) throw new Error("Codex response has no body");
  const items: Array<{ at: number; item: unknown }> = [];
  for await (const event of parseSseJsonEvents(response.body)) {
    if (event.type === "response.output_item.done" && event.item) items.push({ at: event.output_index ?? items.length, item: event.item });
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      const result = event.response ?? {};
      if (!result.output?.length && items.length) {
        result.output = items.sort((a, b) => a.at - b.at).map(entry => entry.item);
      }
      return result;
    }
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

/** OpenRouter error shape: numeric `code` equal to the HTTP status. */
function openAIError(res: Response, status: number, message: string, type: string, metadata?: Record<string, unknown>): void {
  res.status(status).json({ error: { message, type, param: null, code: status, ...(metadata ? { metadata } : {}) } });
}

function noAccounts(res: Response, provider: string): void {
  openAIError(res, 503, `No ${provider} subscription accounts configured`, "service_unavailable");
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

/** OpenRouter mid-stream error: an error chunk with finish_reason "error". */
function endStreamWithError(res: Response, message: string, model: string, provider: Provider): void {
  const chunk = {
    id: `chatcmpl-${randomUUID()}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
    provider: PROVIDER_NAMES[provider],
    error: { code: 502, message, type: "upstream_error" },
    choices: [{ index: 0, delta: { content: "" }, finish_reason: "error", native_finish_reason: null }],
  };
  res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}
