import { createHash, randomUUID } from "crypto";
import express, { type Express, type Request, type Response } from "express";
import { forwardOpenAICodexResponse } from "../providers/openai/codex-transport.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";
import { selectRoute } from "../providers/route-selector.js";
import { anthropicToChat, chatToAnthropic, chatToResponses, responsesToChat } from "../protocol/chat-completions.js";
import type { ChatCompletionRequest } from "../protocol/chat-completions-types.js";
import type { ModelRoutingConfig } from "../protocol/model-ref.js";
import type { OpenAIUsage } from "./openai-usage.js";
import type { Account } from "./types.js";

type Provider = "anthropic" | "openai";
type ForwardArgs = { body: unknown; headers: Record<string, string>; account: unknown; stream: boolean };
type Forward = (args: ForwardArgs) => Promise<globalThis.Response>;

export interface ChatCompletionsOptions {
  getAnthropicAccount: () => Account | null;
  getOpenAIAccount: () => OpenAISubscriptionAccount | null;
  prepareAnthropicAccount?: (account: Account) => Promise<boolean>;
  prepareOpenAIAccount?: (account: OpenAISubscriptionAccount) => Promise<boolean>;
  forwardAnthropic?: Forward;
  forwardOpenAI?: Forward;
  modelRouting?: ModelRoutingConfig;
  onUsage?: (req: Request, details: { accountId: string; model: string; statusCode: number; usage: OpenAIUsage }) => void;
}

const defaultAnthropic: Forward = ({ body, headers }) => fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify(body) });
const defaultOpenAI: Forward = ({ body, account, stream, headers }) => forwardOpenAICodexResponse({ body: body as never, account: account as OpenAISubscriptionAccount, stream, headers });

export function mountChatCompletionsRoute(app: Express, opts: ChatCompletionsOptions): void {
  app.post("/v1/chat/completions", express.json({ limit: "50mb" }), async (req, res) => {
    try {
      const request = req.body as ChatCompletionRequest;
      const validation = validateRequest(request);
      if (validation) return openAIError(res, 400, validation, "invalid_request_error", "invalid_request");
      const route = selectRoute(request.model, opts.modelRouting);
      const sessionId = sessionIdFor(req._ccKeyId);

      if (route.provider === "anthropic_subscription") {
        const account = opts.getAnthropicAccount();
        if (!account) return noAccounts(res, "Anthropic");
        if (opts.prepareAnthropicAccount && !await opts.prepareAnthropicAccount(account)) return openAIError(res, 401, "Anthropic token refresh failed", "authentication_error", "authentication_error");
        const body = chatToAnthropic(request);
        body.metadata = { user_id: `cc-router-${sessionId}` };
        const upstream = await (opts.forwardAnthropic ?? defaultAnthropic)({ body, headers: claudeHeaders(account.tokens.accessToken, sessionId), account, stream: request.stream === true });
        await finish(upstream, req, res, request, account.id, route.upstreamModel, "anthropic", opts);
      } else {
        const account = opts.getOpenAIAccount();
        if (!account) return noAccounts(res, "OpenAI");
        if (opts.prepareOpenAIAccount && !await opts.prepareOpenAIAccount(account)) return openAIError(res, 401, "OpenAI token refresh failed", "authentication_error", "authentication_error");
        const ignored = [request.temperature !== undefined ? "temperature" : "", request.top_p !== undefined ? "top_p" : ""].filter(Boolean);
        if (ignored.length) res.setHeader("x-cc-router-ignored-params", ignored.join(","));
        const upstream = await (opts.forwardOpenAI ?? defaultOpenAI)({ body: chatToResponses(request), headers: codexHeaders(account, sessionId), account, stream: request.stream === true });
        await finish(upstream, req, res, request, account.id, route.upstreamModel, "openai", opts);
      }
    } catch (error) {
      if (!res.headersSent) openAIError(res, 502, (error as Error).message, "upstream_error", "upstream_error");
      else endStreamWithError(res, (error as Error).message);
    }
  });
}

function validateRequest(body: ChatCompletionRequest): string | null {
  if (!body || typeof body.model !== "string" || !Array.isArray(body.messages)) return "model and messages are required";
  if (body.n !== undefined && body.n !== 1) return "Only n=1 is supported";
  return null;
}

async function finish(upstream: globalThis.Response, req: Request, res: Response, request: ChatCompletionRequest, accountId: string, upstreamModel: string, provider: Provider, opts: ChatCompletionsOptions): Promise<void> {
  if (!upstream.ok) {
    openAIError(res, upstream.status, await upstreamMessage(upstream), upstream.status === 429 ? "rate_limit_error" : "upstream_error", "upstream_error");
    opts.onUsage?.(req, { accountId, model: upstreamModel, statusCode: upstream.status, usage: emptyUsage() });
    return;
  }
  if (request.stream) {
    const usage = await streamAsChat(upstream, res, request.model, provider, request.stream_options?.include_usage === true);
    opts.onUsage?.(req, { accountId, model: upstreamModel, statusCode: upstream.status, usage });
    return;
  }
  const body = provider === "anthropic" ? await upstream.json() : await collectCodex(upstream);
  const result = provider === "anthropic" ? anthropicToChat(body) : responsesToChat(body);
  result.model = request.model;
  res.json(result);
  opts.onUsage?.(req, { accountId, model: upstreamModel, statusCode: upstream.status, usage: { inputTokens: result.usage.prompt_tokens, outputTokens: result.usage.completion_tokens } });
}

async function streamAsChat(upstream: globalThis.Response, res: Response, model: string, provider: Provider, includeUsage: boolean): Promise<OpenAIUsage> {
  if (!upstream.body) throw new Error("Upstream response has no body");
  res.status(upstream.status);
  res.setHeader("content-type", "text/event-stream; charset=utf-8");
  res.setHeader("cache-control", "no-cache");
  res.setHeader("connection", "keep-alive");
  res.flushHeaders();
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const usage = emptyUsage();
  let finishReason: "stop" | "tool_calls" | "length" = "stop";
  let sawTool = false;
  const emit = (delta: Record<string, unknown>, finish: string | null = null, finalUsage?: OpenAIUsage) => {
    const chunk: Record<string, unknown> = { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] };
    if (finalUsage) chunk.usage = { prompt_tokens: finalUsage.inputTokens, completion_tokens: finalUsage.outputTokens, total_tokens: finalUsage.inputTokens + finalUsage.outputTokens };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };
  emit({ role: "assistant", content: "" });
  for await (const event of sseEvents(upstream.body)) {
    if (provider === "anthropic") {
      if (event.type === "message_start") {
        usage.inputTokens = event.message?.usage?.input_tokens ?? usage.inputTokens;
        usage.outputTokens = event.message?.usage?.output_tokens ?? usage.outputTokens;
      } else if (event.type === "message_delta") {
        usage.outputTokens = event.usage?.output_tokens ?? usage.outputTokens;
        if (event.delta?.stop_reason === "max_tokens") finishReason = "length";
        if (event.delta?.stop_reason === "tool_use") finishReason = "tool_calls";
      } else if (event.type === "content_block_delta" && event.delta?.type === "text_delta") emit({ content: event.delta.text });
      else if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
        sawTool = true;
        emit({ tool_calls: [{ index: event.index ?? 0, id: event.content_block.id, type: "function", function: { name: event.content_block.name, arguments: "" } }] });
      } else if (event.type === "content_block_delta" && event.delta?.type === "input_json_delta") emit({ tool_calls: [{ index: event.index ?? 0, function: { arguments: event.delta.partial_json ?? "" } }] });
      else if (event.type === "error") throw new Error(event.error?.message ?? "Anthropic stream failed");
    } else {
      if (event.type === "response.output_text.delta") emit({ content: event.delta });
      else if (event.type === "response.output_item.added" && event.item?.type === "function_call") {
        sawTool = true;
        emit({ tool_calls: [{ index: event.output_index ?? 0, id: event.item.call_id, type: "function", function: { name: event.item.name, arguments: event.item.arguments ?? "" } }] });
      } else if (event.type === "response.function_call_arguments.delta") emit({ tool_calls: [{ index: event.output_index ?? 0, function: { arguments: event.delta ?? "" } }] });
      else if (event.type === "response.completed") {
        usage.inputTokens = event.response?.usage?.input_tokens ?? usage.inputTokens;
        usage.outputTokens = event.response?.usage?.output_tokens ?? usage.outputTokens;
        if (event.response?.status === "incomplete") finishReason = "length";
      } else if (event.type === "error" || event.type === "response.failed") throw new Error(event.error?.message ?? event.response?.error?.message ?? "OpenAI stream failed");
    }
  }
  if (sawTool) finishReason = "tool_calls";
  emit({}, finishReason);
  if (includeUsage) emit({}, null, usage);
  res.write("data: [DONE]\n\n");
  res.end();
  return usage;
}

async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const payload = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (!payload || payload === "[DONE]") continue;
        try { yield JSON.parse(payload); } catch { /* Provider keepalive or malformed event. */ }
      }
      if (done) break;
    }
  } finally { reader.releaseLock(); }
}

async function collectCodex(response: globalThis.Response): Promise<any> {
  if (!response.body) throw new Error("Codex response has no body");
  for await (const event of sseEvents(response.body)) {
    if (event.type === "response.completed") return event.response;
    if (event.type === "response.failed" || event.type === "error") throw new Error(event.error?.message ?? event.response?.error?.message ?? "Codex request failed");
  }
  throw new Error("Codex stream ended without response.completed");
}

function claudeHeaders(token: string, sessionId: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "claude-code-20250219,oauth-2025-04-20", "x-app": "cli", "x-claude-code-session-id": sessionId, "user-agent": "claude-cli/2.1.332 (external, sdk-cli)", "anthropic-dangerous-direct-browser-access": "true" };
}

function codexHeaders(account: OpenAISubscriptionAccount, sessionId: string): Record<string, string> {
  const accountId = chatGptAccountId(account.accessToken);
  return { authorization: `Bearer ${account.accessToken}`, "content-type": "application/json", accept: "text/event-stream", originator: "codex_exec", "user-agent": "codex_exec/0.172.0", version: "0.172.0", "openai-beta": "responses_websockets=2026-02-06", session_id: sessionId, ...(accountId ? { "chatgpt-account-id": accountId } : {}) };
}

function sessionIdFor(keyId: string | null | undefined): string { return createHash("sha256").update(keyId ?? "cc-router-legacy").digest("hex").slice(0, 36); }
function chatGptAccountId(token: string): string | undefined { try { const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as Record<string, any>; return payload["https://api.openai.com/auth"]?.chatgpt_account_id; } catch { return undefined; } }
function openAIError(res: Response, status: number, message: string, type: string, code: string): void { res.status(status).json({ error: { message, type, param: null, code } }); }
function noAccounts(res: Response, provider: string): void { openAIError(res, 503, `No ${provider} subscription accounts configured`, "service_unavailable", "no_accounts"); }
async function upstreamMessage(response: globalThis.Response): Promise<string> { const text = await response.text(); try { const body = JSON.parse(text); return body.error?.message ?? body.message ?? `Upstream returned ${response.status}`; } catch { return text.slice(0, 500) || `Upstream returned ${response.status}`; } }
function emptyUsage(): OpenAIUsage { return { inputTokens: 0, outputTokens: 0 }; }
function endStreamWithError(res: Response, message: string): void { res.write(`data: ${JSON.stringify({ error: { message, type: "upstream_error", param: null, code: "upstream_error" } })}\n\n`); res.write("data: [DONE]\n\n"); res.end(); }
