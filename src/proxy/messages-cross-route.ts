import express from "express";
import type { Express, NextFunction, Request, Response } from "express";
import { selectRoute } from "../providers/route-selector.js";
import { anthropicToOpenAIResponses } from "../protocol/anthropic-to-openai.js";
import { openAIResponseToAnthropicMessage } from "../protocol/openai-response-to-anthropic.js";
import { OpenAIProtocolError } from "../protocol/openai-function-call.js";
import { createOpenAIStreamToAnthropicNormalizer } from "../protocol/openai-stream-to-anthropic.js";
import { encodeSseEvent, parseSseLines } from "../protocol/sse.js";
import { codexSessionHeaders, forwardOpenAICodexResponse, keySessionId } from "../providers/openai/codex-transport.js";
import type { AnthropicMessagesRequest } from "../protocol/anthropic-types.js";
import type { OpenAIFunctionCall, OpenAIResponseCompleted, OpenAIResponseOutputItem } from "../protocol/openai-responses-types.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";
import type { ModelRoutingConfig } from "../protocol/model-ref.js";
import type { ModelCatalog } from "../providers/model-catalog.js";
import { readOpenAIUsage, type OpenAIUsage } from "./openai-usage.js";
import {
  anthropicError,
  anthropicErrorType,
  estimateAnthropicInputTokens,
  isContextLengthError,
  promptTooLongMessage,
  upstreamErrorCode,
  upstreamErrorMessage,
  validateAnthropicMessagesRequest,
} from "../protocol/anthropic-compat.js";

declare module "express-serve-static-core" {
  interface Request {
    _ccRawBody?: Buffer;
  }
}

type ForwardOpenAI = typeof forwardOpenAICodexResponse;

const PING_INTERVAL_MS = 10_000;

export interface MessagesCrossProviderRouteOptions {
  getOpenAIAccount: () => OpenAISubscriptionAccount | null;
  prepareOpenAIAccount?: (account: OpenAISubscriptionAccount) => Promise<boolean>;
  forwardOpenAI?: ForwardOpenAI;
  modelRouting?: ModelRoutingConfig;
  /** When set, unknown openai/* model ids are rejected before reaching Codex. */
  catalog?: ModelCatalog;
  onUsage?: (req: Request, details: { accountId: string; model: string; statusCode: number; usage: OpenAIUsage }) => void;
}

/**
 * An error from OpenAI, in the Anthropic shape and status. A rejected account
 * token becomes a retryable 502: the client's own key is fine, and Anthropic
 * clients treat 401 as "sign in again".
 */
async function sendUpstreamError(upstream: globalThis.Response, res: Response): Promise<void> {
  const text = await upstream.text().catch(() => "");
  const message = upstreamErrorMessage(text);
  if (isContextLengthError(upstreamErrorCode(text), message)) {
    res.status(400).json(anthropicError("invalid_request_error", promptTooLongMessage(message)));
    return;
  }
  const status = upstream.status === 401 || upstream.status === 403 ? 502 : upstream.status;
  const retryAfter = upstream.headers.get("retry-after");
  if (retryAfter) res.setHeader("retry-after", retryAfter);
  res.status(status).json(anthropicError(
    status === 502 ? "api_error" : anthropicErrorType(status),
    `OpenAI returned HTTP ${upstream.status}${message ? `: ${message}` : ""}`,
  ));
}

async function sendOpenAIAsAnthropic(
  upstream: globalThis.Response,
  res: Response,
  requestedStream: boolean,
  estimatedInputTokens: number,
): Promise<void> {
  if (!upstream.ok) {
    await sendUpstreamError(upstream, res);
    return;
  }
  try {
    const contentType = upstream.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      if (requestedStream) {
        await sendOpenAIStreamAsAnthropic(upstream, res, estimatedInputTokens);
        return;
      }

      res.status(upstream.status).json(await collectOpenAIStreamAsAnthropicMessage(upstream));
      return;
    }

    if (!contentType.includes("application/json")) {
      res.status(upstream.status);
      res.setHeader("content-type", contentType || "text/plain");
      res.send(await upstream.text());
      return;
    }

    const json = await upstream.json() as OpenAIResponseCompleted;
    res.status(upstream.status).json(openAIResponseToAnthropicMessage(json));
  } catch (error) {
    if (!(error instanceof OpenAIProtocolError) || res.headersSent) throw error;
    if (isContextLengthError(undefined, error.message)) {
      res.status(400).json(anthropicError("invalid_request_error", promptTooLongMessage(error.message)));
      return;
    }
    res.status(502).json(anthropicError("api_error", `Invalid or incomplete response from OpenAI: ${error.message}`));
  }
}

async function collectOpenAIStreamAsAnthropicMessage(upstream: globalThis.Response): Promise<ReturnType<typeof openAIResponseToAnthropicMessage>> {
  const reader = upstream.body?.getReader();
  if (!reader) {
    return openAIResponseToAnthropicMessage({ id: "", model: "", output: [], usage: {} });
  }

  const decoder = new TextDecoder();
  let remainder = "";
  let id = "";
  let model = "";
  let usage: OpenAIResponseCompleted["usage"] = {};
  let completed = false;
  let status = "completed" as OpenAIResponseCompleted["status"];
  let incompleteDetails: OpenAIResponseCompleted["incomplete_details"] = null;
  const textByIndex = new Map<number, string>();
  const refusalByIndex = new Map<number, string>();
  const argumentsByIndex = new Map<number, string>();
  const pendingCallsByIndex = new Map<number, OpenAIFunctionCall>();
  const callsByIndex = new Map<number, OpenAIFunctionCall>();

  const applyEvent = (event: unknown) => {
    if (typeof event !== "object" || event === null) return;
    const openAIEvent = event as {
      type?: string;
      delta?: string;
      arguments?: string;
      output_index?: number;
      item?: { type?: string; call_id?: string; name?: string; arguments?: string };
      response?: {
        id?: string;
        model?: string;
        usage?: OpenAIResponseCompleted["usage"];
        incomplete_details?: OpenAIResponseCompleted["incomplete_details"];
        error?: { message?: string } | null;
      };
    };
    const outputIndex = openAIEvent.output_index ?? 0;

    if (openAIEvent.type === "response.created") {
      id = openAIEvent.response?.id ?? id;
      model = openAIEvent.response?.model ?? model;
      return;
    }

    if (openAIEvent.type === "response.output_text.delta") {
      textByIndex.set(outputIndex, (textByIndex.get(outputIndex) ?? "") + (openAIEvent.delta ?? ""));
      return;
    }

    if (openAIEvent.type === "response.refusal.delta") {
      refusalByIndex.set(outputIndex, (refusalByIndex.get(outputIndex) ?? "") + (openAIEvent.delta ?? ""));
      return;
    }

    if (openAIEvent.type === "response.output_item.added") {
      const item = openAIEvent.item;
      if (item?.type === "function_call") {
        if (!item.call_id?.trim() || !item.name?.trim()) {
          throw new OpenAIProtocolError("Invalid OpenAI function call metadata");
        }
        pendingCallsByIndex.set(outputIndex, {
          type: "function_call",
          call_id: item.call_id,
          name: item.name,
          arguments: item.arguments ?? "",
        });
      }
      return;
    }

    if (openAIEvent.type === "response.function_call_arguments.delta") {
      if (!pendingCallsByIndex.has(outputIndex)) return;
      argumentsByIndex.set(outputIndex, (argumentsByIndex.get(outputIndex) ?? "") + (openAIEvent.delta ?? ""));
      return;
    }

    if (openAIEvent.type === "response.function_call_arguments.done") {
      if (pendingCallsByIndex.has(outputIndex) && !argumentsByIndex.has(outputIndex) && openAIEvent.arguments) {
        argumentsByIndex.set(outputIndex, openAIEvent.arguments);
      }
      return;
    }

    if (openAIEvent.type === "response.output_item.done") {
      const item = openAIEvent.item;
      const pending = pendingCallsByIndex.get(outputIndex);
      if (item?.type === "function_call" || pending) {
        const callId = item?.call_id || pending?.call_id;
        const name = item?.name || pending?.name;
        if (!callId?.trim() || !name?.trim()) {
          throw new OpenAIProtocolError("Invalid OpenAI function call metadata");
        }
        callsByIndex.set(outputIndex, {
          type: "function_call",
          call_id: callId,
          name,
          arguments: item?.arguments || argumentsByIndex.get(outputIndex) || pending?.arguments || "",
        });
        pendingCallsByIndex.delete(outputIndex);
      }
      return;
    }

    if (openAIEvent.type === "response.completed" || openAIEvent.type === "response.incomplete") {
      completed = true;
      if (openAIEvent.type === "response.incomplete") {
        status = "incomplete";
        incompleteDetails = openAIEvent.response?.incomplete_details ?? null;
      }
      id = openAIEvent.response?.id ?? id;
      model = openAIEvent.response?.model ?? model;
      usage = openAIEvent.response?.usage ?? usage;
      return;
    }

    if (openAIEvent.type === "response.failed") {
      throw new OpenAIProtocolError(openAIEvent.response?.error?.message ?? "OpenAI response failed");
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;

    const parsed = parseSseLines(remainder + decoder.decode(value, { stream: true }));
    remainder = parsed.remainder;
    parsed.events.forEach(applyEvent);
  }

  const tail = decoder.decode();
  if (tail || remainder) {
    parseSseLines(remainder + tail + "\n").events.forEach(applyEvent);
  }

  if (!completed || (status !== "incomplete" && pendingCallsByIndex.size > 0)) {
    throw new OpenAIProtocolError("OpenAI response stream ended before completion");
  }

  const output: OpenAIResponseOutputItem[] = [...new Set([
    ...textByIndex.keys(),
    ...refusalByIndex.keys(),
    ...callsByIndex.keys(),
  ])]
    .sort((a, b) => a - b)
    .flatMap((index): OpenAIResponseOutputItem[] => {
      const call = callsByIndex.get(index);
      if (call) return [{ ...call, arguments: call.arguments || argumentsByIndex.get(index) || "" }];
      const text = textByIndex.get(index);
      const refusal = refusalByIndex.get(index);
      const content = [
        ...(text ? [{ type: "output_text" as const, text }] : []),
        ...(refusal ? [{ type: "refusal" as const, refusal }] : []),
      ];
      return content.length > 0 ? [{
        type: "message",
        role: "assistant",
        content,
      }] : [];
    });

  return openAIResponseToAnthropicMessage({ id, model, output, usage, status, incomplete_details: incompleteDetails });
}

async function sendOpenAIStreamAsAnthropic(upstream: globalThis.Response, res: Response, estimatedInputTokens: number): Promise<void> {
  res.status(upstream.status);
  res.setHeader("content-type", "text/event-stream");
  res.setHeader("cache-control", "no-cache");
  res.flushHeaders?.();

  const normalizer = createOpenAIStreamToAnthropicNormalizer({ estimatedInputTokens });
  const reader = upstream.body?.getReader();
  if (!reader) {
    res.end();
    return;
  }

  const decoder = new TextDecoder();
  let remainder = "";
  let completed = false;
  // OpenAI sends nothing while a model reasons; Anthropic clients abort a
  // silent stream, so keep it alive the way the Anthropic API does.
  const keepAlive = setInterval(() => { res.write(encodeSseEvent({ type: "ping" })); }, PING_INTERVAL_MS);
  keepAlive.unref?.();

  const writeProtocolError = (detail?: string) => {
    res.write(encodeSseEvent(anthropicError(
      "api_error",
      `Invalid or incomplete response from OpenAI${detail ? `: ${detail}` : ""}`,
    )));
  };

  const forwardEvent = (event: unknown) => {
    const eventType = typeof event === "object" && event !== null
      ? (event as { type?: unknown }).type
      : undefined;
    if (eventType === "response.completed" || eventType === "response.incomplete") completed = true;
    if (eventType === "response.failed") {
      const failure = (event as { response?: { error?: { message?: string; code?: string } } }).response?.error;
      if (isContextLengthError(failure?.code, failure?.message ?? "")) {
        res.write(encodeSseEvent(anthropicError("invalid_request_error", promptTooLongMessage(failure?.message ?? "context window exceeded"))));
        completed = true;
        return;
      }
      throw new OpenAIProtocolError(failure?.message ?? "OpenAI response failed");
    }
    for (const mapped of normalizer.convert(event as Parameters<typeof normalizer.convert>[0])) {
      res.write(encodeSseEvent(mapped));
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      const parsed = parseSseLines(remainder + decoder.decode(value, { stream: true }));
      remainder = parsed.remainder;
      for (const event of parsed.events) {
        forwardEvent(event);
      }
    }

    const tail = decoder.decode();
    if (tail || remainder) {
      const parsed = parseSseLines(remainder + tail + "\n");
      for (const event of parsed.events) {
        forwardEvent(event);
      }
    }

    if (!completed) {
      writeProtocolError();
    }
  } catch (error) {
    if (!(error instanceof OpenAIProtocolError)) throw error;
    writeProtocolError(error.message);
  } finally {
    clearInterval(keepAlive);
    res.end();
  }
}

export function mountMessagesCrossProviderRoute(
  app: Express,
  opts: MessagesCrossProviderRouteOptions,
): void {
  const forwardOpenAI = opts.forwardOpenAI ?? forwardOpenAICodexResponse;
  const prepareOpenAIAccount = opts.prepareOpenAIAccount ?? (async () => true);

  const jsonBody = express.json({
    limit: "10mb",
    verify: (req, _res, buf) => {
      (req as Request)._ccRawBody = Buffer.from(buf);
    },
  });

  /**
   * The OpenAI model a request names, or null when it is a Claude request for
   * the proxied path. Bare ids (gpt-6.2-sol, codex) are checked against the
   * live OpenAI catalog, so they work without the openai/ prefix.
   */
  const resolveOpenAIModel = async (model: unknown, res: Response): Promise<string | null | false> => {
    const requested = typeof model === "string" ? model.trim() : "";
    const route = selectRoute(requested || undefined, opts.modelRouting);
    const prefixed = route.provider === "openai_subscription";
    const maybeOpenAI = prefixed || (!!requested && !requested.includes("/") && !/^claude/i.test(requested));
    if (!maybeOpenAI) return null;
    if (!opts.catalog) return prefixed ? requested : null;

    const resolved = await opts.catalog.resolve(requested);
    if (resolved.ok && resolved.provider === "openai_subscription") return resolved.publicId;
    // A bare id the catalog places with Claude goes to the Claude path; one
    // no provider knows is a 404, not "no Claude account".
    if (!prefixed && (resolved.ok || resolved.status !== 404)) return null;
    res.status(resolved.ok ? 404 : resolved.status).json(anthropicError(
      "not_found_error",
      resolved.ok ? `The model "${requested}" is not an OpenAI model` : resolved.message,
    ));
    return false;
  };

  // OpenAI has no token counter for subscriptions: estimate, as Claude Code
  // only needs it to size the context.
  app.post("/v1/messages/count_tokens", jsonBody, async (req: Request, res: Response, next: NextFunction) => {
    const body = req.body as Partial<AnthropicMessagesRequest> | undefined;
    const model = await resolveOpenAIModel(body?.model, res);
    if (model === false) return;
    if (model === null) {
      next();
      return;
    }
    if (!Array.isArray(body?.messages) || body.messages.length === 0) {
      res.status(400).json(anthropicError("invalid_request_error", "messages: at least one message is required"));
      return;
    }
    res.json({ input_tokens: estimateAnthropicInputTokens(body as AnthropicMessagesRequest) });
  });

  app.post("/v1/messages", jsonBody, async (req: Request, res: Response, next: NextFunction) => {
    const model = await resolveOpenAIModel((req.body as { model?: unknown } | undefined)?.model, res);
    if (model === false) return;
    if (model === null) {
      next();
      return;
    }

    const invalid = validateAnthropicMessagesRequest(req.body);
    if (invalid) {
      res.status(400).json(anthropicError("invalid_request_error", invalid));
      return;
    }
    const request: AnthropicMessagesRequest = { ...(req.body as AnthropicMessagesRequest), model };

    const account = opts.getOpenAIAccount();
    if (!account) {
      res.status(503).json(anthropicError("overloaded_error", "No OpenAI subscription account is available. Add one with: cc-router accounts login-openai"));
      return;
    }

    const ready = await prepareOpenAIAccount(account);
    if (!ready) {
      res.status(502).json(anthropicError(
        "api_error",
        account.lastError ?? `OpenAI account "${account.id}" could not refresh its token`,
      ));
      return;
    }

    const body = anthropicToOpenAIResponses(request, opts.modelRouting);
    const upstream = await forwardOpenAI({
      account,
      body,
      stream: body.stream === true,
      headers: codexSessionHeaders(req.headers, keySessionId(req._ccKeyId)),
    });
    const usage = readOpenAIUsage(upstream.clone());
    await sendOpenAIAsAnthropic(upstream, res, request.stream === true, estimateAnthropicInputTokens(request));
    opts.onUsage?.(req, { accountId: account.id, model: body.model, statusCode: upstream.status, usage: await usage });
  });
}
