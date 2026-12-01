import type { AnthropicContent, AnthropicMessagesRequest } from "./anthropic-types.js";

/**
 * Helpers that make an OpenAI-backed /v1/messages answer like the Anthropic
 * Messages API: request validation, error bodies, usage and token estimates.
 */

export type AnthropicErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "permission_error"
  | "not_found_error"
  | "request_too_large"
  | "rate_limit_error"
  | "api_error"
  | "overloaded_error";

export interface AnthropicErrorBody {
  type: "error";
  error: { type: AnthropicErrorType; message: string };
}

export function anthropicError(type: AnthropicErrorType, message: string): AnthropicErrorBody {
  return { type: "error", error: { type, message } };
}

/** Error type the Anthropic API uses for an HTTP status. */
export function anthropicErrorType(status: number): AnthropicErrorType {
  if (status === 400 || status === 422) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 413) return "request_too_large";
  if (status === 429) return "rate_limit_error";
  if (status === 503 || status === 529) return "overloaded_error";
  return "api_error";
}

const ROLES = new Set(["user", "assistant", "system"]);

/**
 * The checks the Messages API applies before running a model, so a malformed
 * request fails with 400 instead of reaching the provider.
 */
export function validateAnthropicMessagesRequest(body: unknown): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "Request body must be a JSON object";
  const req = body as Record<string, unknown>;
  if (typeof req["model"] !== "string" || !req["model"].trim()) return "model: Field required";
  const maxTokens = req["max_tokens"];
  if (maxTokens === undefined) return "max_tokens: Field required";
  if (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < 1) {
    return "max_tokens: Input should be a positive integer";
  }
  const messages = req["messages"];
  if (!Array.isArray(messages)) return "messages: Field required";
  if (messages.length === 0) return "messages: at least one message is required";
  for (const [i, message] of messages.entries()) {
    if (typeof message !== "object" || message === null) return `messages.${i}: Input should be an object`;
    const { role, content } = message as { role?: unknown; content?: unknown };
    if (typeof role !== "string" || !ROLES.has(role)) return `messages.${i}.role: Input should be 'user' or 'assistant'`;
    if (typeof content !== "string" && !Array.isArray(content)) return `messages.${i}.content: Field required`;
  }
  const tools = req["tools"];
  if (tools !== undefined) {
    if (!Array.isArray(tools)) return "tools: Input should be a valid list";
    for (const [i, tool] of tools.entries()) {
      const { type, name, input_schema } = (tool ?? {}) as { type?: unknown; name?: unknown; input_schema?: unknown };
      if (type !== undefined && type !== "custom") {
        return `tools.${i}: tool type "${String(type)}" runs on Anthropic's servers and is not available for OpenAI models`;
      }
      if (typeof name !== "string" || !name) return `tools.${i}.name: Field required`;
      if (typeof input_schema !== "object" || input_schema === null) return `tools.${i}.input_schema: Field required`;
    }
  }
  return null;
}

/** OpenAI usage, in Anthropic's terms: input_tokens excludes cache reads. */
export function anthropicUsage(usage: {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number };
} | undefined): {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
} {
  const input = usage?.input_tokens ?? 0;
  const cached = Math.min(usage?.input_tokens_details?.cached_tokens ?? 0, input);
  return {
    input_tokens: input - cached,
    output_tokens: usage?.output_tokens ?? 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cached,
  };
}

/** stop_reason for a response OpenAI ended early. */
export function incompleteStopReason(reason: string | undefined): "max_tokens" | "refusal" {
  return reason === "content_filter" ? "refusal" : "max_tokens";
}

const CHARS_PER_TOKEN = 4;
const IMAGE_TOKENS = 1_600;
/** Rough tokens per byte of an attached file (a PDF page is ~3 KB of text, ~1.5k tokens with its image). */
const FILE_TOKENS_PER_BYTE = 0.1;
const MESSAGE_OVERHEAD = 4;

function textTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function contentTokens(content: AnthropicContent | undefined | unknown): number {
  if (typeof content === "string") return textTokens(content);
  if (!Array.isArray(content)) return 0;
  let tokens = 0;
  for (const block of content as Array<Record<string, any>>) {
    switch (block?.type) {
      case "text": tokens += textTokens(String(block.text ?? "")); break;
      case "image": tokens += IMAGE_TOKENS; break;
      case "document": {
        const source = block.source ?? {};
        if (source.type === "base64") tokens += Math.ceil(String(source.data ?? "").length * 0.75 * FILE_TOKENS_PER_BYTE);
        else if (source.type === "text") tokens += textTokens(String(source.data ?? ""));
        else tokens += contentTokens(source.content);
        break;
      }
      case "tool_use": tokens += textTokens(`${block.name ?? ""}${JSON.stringify(block.input ?? {})}`); break;
      case "tool_result": tokens += contentTokens(block.content); break;
      default: break; // thinking blocks are dropped before reaching OpenAI
    }
  }
  return tokens;
}

/**
 * Estimated input tokens of a Messages request sent to an OpenAI model. OpenAI
 * has no token-counting endpoint for subscriptions, so this backs
 * /v1/messages/count_tokens and the usage in message_start.
 */
export function estimateAnthropicInputTokens(req: Pick<AnthropicMessagesRequest, "system" | "messages" | "tools">): number {
  let tokens = 0;
  if (typeof req.system === "string") tokens += textTokens(req.system);
  else if (Array.isArray(req.system)) tokens += req.system.reduce((sum, block) => sum + textTokens(block.text ?? ""), 0);
  for (const message of req.messages ?? []) tokens += MESSAGE_OVERHEAD + contentTokens(message.content);
  for (const tool of req.tools ?? []) tokens += textTokens(`${tool.name}${tool.description ?? ""}${JSON.stringify(tool.input_schema ?? {})}`);
  return Math.max(1, tokens);
}

/**
 * OpenAI's "context window exceeded" error, from its code or wording. Claude
 * Code compacts and retries only on Anthropic's wording, so it is rewritten.
 */
export function isContextLengthError(code: string | undefined, message: string): boolean {
  return code === "context_length_exceeded" ||
    /context[_ ](length|window)|maximum context|too many tokens|prompt is too long|input is too long/i.test(message);
}

/** The Anthropic "prompt is too long" message, with Claude Code's stable token. */
export function promptTooLongMessage(detail: string): string {
  return `prompt is too long: ${detail} (capability_rejected: prompt_too_long)`;
}

/** The error code from an OpenAI error body, if any. */
export function upstreamErrorCode(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown } };
    return typeof parsed.error?.code === "string" ? parsed.error.code : undefined;
  } catch {
    return undefined;
  }
}

/** The provider's error message, from an OpenAI or ChatGPT backend error body. */
export function upstreamErrorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; detail?: unknown; message?: unknown };
    if (typeof parsed.error === "object" && typeof parsed.error?.message === "string") return parsed.error.message;
    if (typeof parsed.error === "string") return parsed.error;
    if (typeof parsed.detail === "string") return parsed.detail;
    if (typeof parsed.message === "string") return parsed.message;
  } catch { /* not JSON */ }
  return text.trim().slice(0, 500);
}
