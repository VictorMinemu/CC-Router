import { isIP } from "net";
import { parseModelRef, type ModelRoutingConfig } from "./model-ref.js";
import type { AnthropicMessagesRequest } from "./anthropic-types.js";
import type { OpenAIResponseCompleted, OpenAIResponsesRequest } from "./openai-responses-types.js";
import type {
  ChatCompletion,
  ChatCompletionRequest,
  ChatContentPart,
  ChatFilePart,
  ChatImageOutput,
  ChatMessage,
  ChatUsage,
} from "./chat-completions-types.js";
import { DEFAULT_IMAGE_DRIVER_MODEL, DEFAULT_IMAGE_MODEL, isImageModel } from "./image-defaults.js";
import {
  claudeReasoningDetails,
  claudeThinking,
  claudeThinkingBlocks,
  codexReasoning,
  codexReasoningDetails,
  codexReasoningItems,
  reasoningPlan,
  validateReasoning,
} from "./reasoning.js";
import { stopSequences } from "./stop-matcher.js";

/**
 * Mandatory first system block for Claude subscription (OAuth) requests.
 * Without it Anthropic answers 429 and does not bill the subscription
 * (docs/superpowers/spikes/2026-11-30-gateway-spike-findings.md §5).
 */
export const CLAUDE_SUBSCRIPTION_SYSTEM = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

export const PROVIDER_NAMES = { anthropic: "Anthropic", openai: "OpenAI" } as const;

const DATA_IMAGE = /^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
const DATA_FILE = /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/;
const ROLES = new Set(["system", "developer", "user", "assistant", "tool"]);
const TOOL_CHOICE_MODES = new Set(["none", "auto", "required"]);
const MODALITIES = new Set(["text", "image"]);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_STOP_SEQUENCES = 16;

type NamedToolChoice = { type: "function"; function: { name: string } };

// ─── Validation ──────────────────────────────────────────────────────────────

function validBase64(value: string, maxBytes: number): boolean {
  if (value.length % 4 !== 0) return false;
  try {
    const bytes = Buffer.from(value, "base64");
    return bytes.length <= maxBytes && bytes.toString("base64") === value;
  } catch {
    return false;
  }
}

function privateIPv4(host: string): boolean {
  const [a, b] = host.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127) // carrier-grade NAT
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

/**
 * IPv4 embedded in IPv6: mapped (`::ffff:`), IPv4-compatible (`::`) and
 * NAT64 (`64:ff9b::`), in dotted or hex form. Returns the IPv4 or null.
 */
function embeddedIPv4(host: string): string | null {
  const m = /^(?:::ffff:|::|64:ff9b::)(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(host);
  if (!m) return null;
  if (m[1]) return m[1];
  const hi = parseInt(m[2], 16);
  const lo = parseInt(m[3], 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

function privateIPv6(host: string): boolean {
  const embedded = embeddedIPv4(host);
  if (embedded) return privateIPv4(embedded);
  return host === "::" || host === "::1"
    || /^f[cd][0-9a-f]{0,2}:/.test(host)    // fc00::/7 unique local
    || /^fe[89ab][0-9a-f]?:/.test(host);   // fe80::/10 link local
}

/**
 * Defence in depth for image and file URLs (the provider, not CC-Router,
 * fetches them). IP rules apply only to IP literals, so hostnames such as
 * fda.gov pass.
 */
function safePublicUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return false;
  const family = isIP(host);
  if (family === 4) return !privateIPv4(host);
  if (family === 6) return !privateIPv6(host);
  return true;
}

function validateTools(req: ChatCompletionRequest): string | null {
  if (req.tools !== undefined && req.tools !== null) {
    if (!Array.isArray(req.tools)) return "tools must be an array";
    for (const tool of req.tools) {
      if (!tool || tool.type !== "function" || typeof tool.function?.name !== "string" || !tool.function.name) {
        return "tools must contain {type:\"function\", function:{name}} entries";
      }
    }
  }
  const choice = req.tool_choice as unknown;
  if (choice === undefined || choice === null) return null;
  if (typeof choice === "string") {
    if (!TOOL_CHOICE_MODES.has(choice)) return "tool_choice must be none, auto, required, or a function";
    return choice === "required" && !req.tools?.length ? "tool_choice \"required\" needs at least one entry in tools" : null;
  }
  const named = choice as Partial<NamedToolChoice>;
  if (named.type !== "function" || typeof named.function?.name !== "string") {
    return "tool_choice must be none, auto, required, or a function";
  }
  if (!req.tools?.some(t => t.function.name === named.function!.name)) {
    return `tool_choice names function "${named.function.name}" which is not in tools`;
  }
  return null;
}

function validateFilePart(part: ChatFilePart): string | null {
  const file = part.file;
  if (!file || typeof file !== "object") return "File content parts require a file object";
  if (file.file_id !== undefined) return "file_id is not supported; send file_data as a base64 data URL or a public URL";
  if (typeof file.file_data !== "string" || !file.file_data) return "File content parts require file_data";
  if (!file.file_data.startsWith("data:")) {
    return safePublicUrl(file.file_data) ? null : "File URL must be a safe public http(s) URL";
  }
  const match = DATA_FILE.exec(file.file_data);
  if (!match || !validBase64(match[2], MAX_FILE_BYTES)) return "File data URL must be base64 and at most 32 MB";
  if (match[1] !== "application/pdf" && !match[1].startsWith("text/")) return "Files must be PDF (application/pdf) or plain text (text/*)";
  return null;
}

function validateContentPart(part: ChatContentPart, role: ChatMessage["role"]): string | null {
  if (!part || typeof part !== "object" || !("type" in part)) return "Each content part must be an object with a type";
  const type = (part as { type: unknown }).type;
  if (type === "text") return typeof (part as { text?: unknown }).text === "string" ? null : "Text content parts require a string text field";
  if (role !== "user") return "Image, file and other media content parts are only supported in user messages";
  if (type === "input_audio") return "Audio input is not supported: neither Claude nor ChatGPT subscriptions accept audio";
  if (type === "video_url" || type === "input_video") return "Video input is not supported by Claude or ChatGPT subscriptions";
  if (type === "file") return validateFilePart(part as ChatFilePart);
  if (type !== "image_url" || typeof (part as { image_url?: { url?: unknown } }).image_url?.url !== "string") {
    return "Each content part must be text, image_url, or file";
  }
  const url = (part as { image_url: { url: string } }).image_url.url;
  if (url.startsWith("data:")) {
    const match = DATA_IMAGE.exec(url);
    if (!match || !validBase64(match[2], MAX_IMAGE_BYTES)) return "Image data URL must contain a supported media type and valid base64 data";
  } else if (!safePublicUrl(url)) {
    return "Image URL must use safe public http; accepted schemes are http, https, or base64 data URL";
  }
  return null;
}

function validateMessage(message: ChatMessage): string | null {
  if (!message || typeof message !== "object") return "Each message must be an object";
  if (!ROLES.has(message.role)) return "Each message role must be system, developer, user, assistant, or tool";
  if (message.content !== null && typeof message.content !== "string" && !Array.isArray(message.content)) {
    return "Message content must be a string, array, or null";
  }
  if (message.tool_calls !== undefined && (!Array.isArray(message.tool_calls) || message.tool_calls.some(call =>
    !call || call.type !== "function" || typeof call.id !== "string"
    || typeof call.function?.name !== "string" || typeof call.function?.arguments !== "string"))) {
    return "tool_calls must contain valid function calls";
  }
  if (message.reasoning_details !== undefined && !Array.isArray(message.reasoning_details)) return "reasoning_details must be an array";
  if (!Array.isArray(message.content)) return null;
  for (const part of message.content) {
    const error = validateContentPart(part, message.role);
    if (error) return error;
  }
  return null;
}

function validateStop(stop: unknown): string | null {
  if (stop === undefined || stop === null || typeof stop === "string") return null;
  if (!Array.isArray(stop) || stop.some(s => typeof s !== "string")) return "stop must be a string or an array of strings";
  return stop.length > MAX_STOP_SEQUENCES ? `stop accepts at most ${MAX_STOP_SEQUENCES} sequences` : null;
}

function validateModalities(req: ChatCompletionRequest): string | null {
  const modalities = req.modalities as unknown;
  if (modalities === undefined || modalities === null) return null;
  if (!Array.isArray(modalities) || modalities.some(m => !MODALITIES.has(m))) return "modalities must be an array of \"text\" and \"image\"";
  if (wantsImageOutput(req) && parseModelRef(req.model).provider !== "openai_subscription") {
    return "Image output (modalities: [\"image\"]) is only available on openai/* models";
  }
  return null;
}

export function validateChatCompletionRequest(req: ChatCompletionRequest): string | null {
  if (!req || typeof req.model !== "string" || !Array.isArray(req.messages)) return "model and messages are required";
  if (req.messages.length === 0) return "messages must contain at least one message";
  if (req.n !== undefined && req.n !== 1) return "Only n=1 is supported";
  const error = validateTools(req) ?? validateStop(req.stop) ?? validateReasoning(req) ?? validateModalities(req);
  if (error) return error;
  for (const message of req.messages) {
    const messageError = validateMessage(message);
    if (messageError) return messageError;
  }
  return null;
}

// ─── Shared helpers ──────────────────────────────────────────────────────────

function textContent(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  return (content ?? []).filter(p => p.type === "text").map(p => (p as { text: string }).text).join("");
}

function isInstructionRole(role: ChatMessage["role"]): boolean {
  return role === "system" || role === "developer";
}

function namedToolChoice(req: ChatCompletionRequest): NamedToolChoice | null {
  const choice = req.tool_choice as unknown;
  return choice && typeof choice === "object" ? choice as NamedToolChoice : null;
}

function parseArgs(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

export function wantsImageOutput(req: ChatCompletionRequest): boolean {
  return Array.isArray(req.modalities) && req.modalities.includes("image");
}

function requestedMaxTokens(req: ChatCompletionRequest): number | undefined {
  return req.max_completion_tokens ?? req.max_tokens;
}

/**
 * Stop sequences each provider cannot apply itself, so the gateway applies
 * them to the generated text. Claude rejects whitespace-only sequences; Codex
 * has no stop parameter at all.
 */
export function emulatedStopSequences(req: ChatCompletionRequest, provider: "anthropic" | "openai"): string[] {
  const stops = stopSequences(req.stop);
  return provider === "openai" ? stops : stops.filter(s => !s.trim());
}

/** Request parameters the provider receives in another form or not at all. */
export function droppedParams(req: ChatCompletionRequest, provider: "anthropic" | "openai"): string[] {
  const sampling = ["temperature", "top_p"].filter(p => req[p as "temperature" | "top_p"] !== undefined);
  if (provider === "openai") return sampling; // The Codex backend rejects them (spike §4).
  const plan = reasoningPlan(req);
  return plan?.enabled ? sampling : []; // Claude requires the defaults while thinking.
}

// ─── Chat Completions → Anthropic Messages ───────────────────────────────────

function anthropicFile(file: ChatFilePart["file"]): any {
  const title = file.filename ? { title: file.filename } : {};
  const match = DATA_FILE.exec(file.file_data!);
  if (!match) return { type: "document", source: { type: "url", url: file.file_data }, ...title };
  if (match[1] === "application/pdf") {
    return { type: "document", source: { type: "base64", media_type: "application/pdf", data: match[2] }, ...title };
  }
  const text = Buffer.from(match[2], "base64").toString("utf8");
  return { type: "document", source: { type: "text", media_type: "text/plain", data: text }, ...title };
}

function anthropicContent(parts: ChatContentPart[]): any[] {
  return parts.map(part => {
    if (part.type === "text") return { type: "text", text: part.text, ...(part.cache_control ? { cache_control: part.cache_control } : {}) };
    if (part.type === "file") return anthropicFile(part.file);
    const match = DATA_IMAGE.exec(part.image_url.url);
    return match
      ? { type: "image", source: { type: "base64", media_type: match[1], data: match[2] } }
      : { type: "image", source: { type: "url", url: part.image_url.url } };
  });
}

function anthropicSystemBlocks(message: ChatMessage): Array<{ type: "text"; text: string; cache_control?: any }> {
  if (!Array.isArray(message.content)) return [{ type: "text", text: message.content ?? "" }];
  return message.content
    .filter(part => part.type === "text")
    .map(part => ({ type: "text" as const, text: part.text, ...(part.cache_control ? { cache_control: part.cache_control } : {}) }));
}

/**
 * Subscription models reject forced tool_choice ("any"/"tool") and have no
 * response_format, so both are emulated with instructions appended after the
 * client's own system prompt.
 */
function claudeToolChoiceInstruction(req: ChatCompletionRequest): string | null {
  if (!req.tools?.length) return null;
  const named = namedToolChoice(req);
  if (named) return `You must respond by calling the tool \`${named.function.name}\`. Do not answer in plain text.`;
  if (req.tool_choice === "required") return "You must call one of the provided tools. Do not answer in plain text.";
  return null;
}

function claudeResponseFormatInstruction(req: ChatCompletionRequest): string | null {
  const format = req.response_format;
  if (format?.type === "json_object") {
    return "Respond with a single valid JSON object and nothing else: no prose, no code fences.";
  }
  if (format?.type === "json_schema" && format.json_schema?.schema) {
    return "Respond with a single valid JSON value that conforms to this JSON Schema, and nothing else "
      + `(no prose, no code fences): ${JSON.stringify(format.json_schema.schema)}`;
  }
  return null;
}

function claudeEmulationInstructions(req: ChatCompletionRequest): string[] {
  return [claudeToolChoiceInstruction(req), claudeResponseFormatInstruction(req)].filter((t): t is string => t !== null);
}

/** Request parameters that are emulated rather than natively supported on Claude. */
export function claudeEmulatedParams(req: ChatCompletionRequest): string[] {
  const params: string[] = [];
  if (claudeToolChoiceInstruction(req)) params.push("tool_choice");
  if (claudeResponseFormatInstruction(req)) params.push("response_format");
  if (emulatedStopSequences(req, "anthropic").length) params.push("stop");
  return params;
}

function anthropicToolChoice(req: ChatCompletionRequest): AnthropicMessagesRequest["tool_choice"] {
  if (req.tool_choice === "none") return { type: "none" };
  return req.parallel_tool_calls === false ? { type: "auto", disable_parallel_tool_use: true } : { type: "auto" };
}

export function chatToAnthropic(req: ChatCompletionRequest, routing: ModelRoutingConfig = {}): AnthropicMessagesRequest {
  // Anthropic rejects empty text blocks.
  const clientSystem = req.messages.filter(m => isInstructionRole(m.role)).flatMap(anthropicSystemBlocks).filter(block => block.text);
  const emulation = claudeEmulationInstructions(req).map(text => ({ type: "text" as const, text }));
  const plan = reasoningPlan(req);
  const thinking = plan ? claudeThinking(plan, requestedMaxTokens(req)) : null;

  const messages = req.messages.filter(m => !isInstructionRole(m.role)).map(m => {
    if (m.role === "tool") {
      return { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: m.tool_call_id ?? "", content: textContent(m.content) }] };
    }
    const blocks: any[] = m.role === "assistant" && thinking ? claudeThinkingBlocks(m.reasoning_details) : [];
    if (Array.isArray(m.content)) blocks.push(...anthropicContent(m.content));
    else if (m.content) blocks.push({ type: "text", text: m.content });
    for (const call of m.tool_calls ?? []) {
      blocks.push({ type: "tool_use", id: call.id, name: call.function.name, input: parseArgs(call.function.arguments) });
    }
    const plainText = blocks.length === 1 && blocks[0].type === "text" && !blocks[0].cache_control;
    return { role: m.role === "assistant" ? "assistant" as const : "user" as const, content: plainText ? blocks[0].text : blocks };
  });

  const nativeStops = stopSequences(req.stop).filter(s => s.trim());
  return {
    model: parseModelRef(req.model, routing).upstreamModel,
    system: [{ type: "text", text: CLAUDE_SUBSCRIPTION_SYSTEM }, ...clientSystem, ...emulation],
    messages,
    tools: req.tools?.map(t => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters ?? { type: "object" } })),
    max_tokens: thinking?.max_tokens ?? requestedMaxTokens(req) ?? 4096,
    stream: req.stream,
    ...(thinking ? {} : { temperature: req.temperature, top_p: req.top_p }),
    ...(thinking ? { thinking: thinking.thinking } : {}),
    ...(thinking?.output_config ? { output_config: thinking.output_config } : {}),
    ...(nativeStops.length ? { stop_sequences: nativeStops } : {}),
    ...(req.tools?.length ? { tool_choice: anthropicToolChoice(req) } : {}),
  };
}

// ─── Chat Completions → OpenAI Responses (Codex) ─────────────────────────────

function responsesFile(file: ChatFilePart["file"]): any {
  const data = file.file_data!;
  if (!data.startsWith("data:")) return { type: "input_file", file_url: data };
  const isPdf = DATA_FILE.exec(data)?.[1] === "application/pdf";
  return { type: "input_file", filename: file.filename ?? (isPdf ? "document.pdf" : "document.txt"), file_data: data };
}

function responsesContent(message: ChatMessage): any[] {
  const textType = message.role === "assistant" ? "output_text" : "input_text";
  if (typeof message.content === "string" || message.content === null) {
    return [{ type: textType, text: message.content ?? "" }];
  }
  return message.content.map(part => {
    if (part.type === "text") return { type: textType, text: part.text };
    if (part.type === "file") return responsesFile(part.file);
    return { type: "input_image", image_url: part.image_url.url, ...(part.image_url.detail ? { detail: part.image_url.detail } : {}) };
  });
}

function responsesFormat(req: ChatCompletionRequest): NonNullable<OpenAIResponsesRequest["text"]>["format"] | undefined {
  const format = req.response_format;
  if (!format) return undefined;
  if (format.type === "json_schema") {
    return { type: "json_schema", name: format.json_schema?.name, schema: format.json_schema?.schema, strict: format.json_schema?.strict };
  }
  return { type: format.type };
}

/** `imageDriver` is the chat model that runs the image tool when the client names an image model. */
export function chatToResponses(req: ChatCompletionRequest, routing: ModelRoutingConfig = {}, imageDriver?: string): OpenAIResponsesRequest {
  const instructions = req.messages
    .filter(m => isInstructionRole(m.role))
    .map(m => textContent(m.content))
    .join("\n") || "You are a helpful assistant.";

  const input: any[] = [];
  for (const m of req.messages.filter(m => !isInstructionRole(m.role))) {
    if (m.role === "tool") {
      input.push({ type: "function_call_output", call_id: m.tool_call_id ?? "", output: textContent(m.content) });
      continue;
    }
    if (m.role === "assistant") input.push(...codexReasoningItems(m.reasoning_details));
    input.push({ role: m.role, content: responsesContent(m) });
    for (const call of m.tool_calls ?? []) {
      input.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments });
    }
  }

  let model = parseModelRef(req.model, routing).upstreamModel;
  const tools: any[] = req.tools?.map(t => ({ type: "function", name: t.function.name, description: t.function.description, parameters: t.function.parameters ?? { type: "object" } })) ?? [];
  const named = namedToolChoice(req);
  let toolChoice = named
    ? { type: "function" as const, name: named.function.name }
    : (req.tool_choice ?? undefined) as OpenAIResponsesRequest["tool_choice"];

  if (wantsImageOutput(req)) {
    // An image model id (openai/gpt-image-*) picks the image tool's model; a
    // chat model then drives it.
    const imageModel = isImageModel(model) ? model : DEFAULT_IMAGE_MODEL;
    if (isImageModel(model)) model = imageDriver ?? routing.openAIDefaultModel ?? DEFAULT_IMAGE_DRIVER_MODEL;
    tools.push({ type: "image_generation", model: imageModel, output_format: "png" });
    toolChoice ??= { type: "image_generation" };
  }

  const format = responsesFormat(req);
  const plan = reasoningPlan(req);
  return {
    model,
    instructions,
    input,
    // The image tool is only ever added by the gateway, so the shared type stays function-only.
    tools: tools.length ? tools as OpenAIResponsesRequest["tools"] : undefined,
    max_output_tokens: requestedMaxTokens(req),
    stream: req.stream,
    tool_choice: toolChoice,
    parallel_tool_calls: req.parallel_tool_calls,
    ...(format ? { text: { format } } : {}),
    ...(plan ? codexReasoning(plan) : {}),
  };
}

// ─── Provider responses → Chat Completions ───────────────────────────────────

export interface ChatOutputOptions {
  /** reasoning.exclude: the model reasons but its reasoning is not returned. */
  hideReasoning?: boolean;
}

export function anthropicFinishReason(stopReason: string | undefined, hasCalls: boolean): string {
  if (stopReason === "max_tokens") return "length";
  if (stopReason === "refusal") return "content_filter";
  if (hasCalls || stopReason === "tool_use") return "tool_calls";
  return "stop";
}

function responsesFinishReason(body: OpenAIResponseCompleted, hasCalls: boolean): string {
  if (body.status === "incomplete") {
    return body.incomplete_details?.reason === "content_filter" ? "content_filter" : "length";
  }
  return hasCalls ? "tool_calls" : "stop";
}

function responsesNativeFinishReason(body: OpenAIResponseCompleted): string {
  return body.status === "incomplete" ? body.incomplete_details?.reason ?? "incomplete" : body.status ?? "completed";
}

/** OpenAI semantics: prompt_tokens includes cached tokens. */
export function anthropicUsage(usage: any): ChatUsage {
  const cacheRead = usage?.cache_read_input_tokens ?? 0;
  const cacheWrite = usage?.cache_creation_input_tokens ?? 0;
  const prompt = (usage?.input_tokens ?? 0) + cacheRead + cacheWrite;
  const completion = usage?.output_tokens ?? 0;
  return chatUsage(prompt, completion, cacheRead, cacheWrite, usage?.output_tokens_details?.thinking_tokens ?? 0);
}

export function responsesUsage(usage: any): ChatUsage {
  return chatUsage(
    usage?.input_tokens ?? 0, usage?.output_tokens ?? 0,
    usage?.input_tokens_details?.cached_tokens ?? 0, usage?.input_tokens_details?.cache_write_tokens ?? 0,
    usage?.output_tokens_details?.reasoning_tokens ?? 0,
  );
}

function chatUsage(prompt: number, completion: number, cached: number, cacheWrite: number, reasoning: number): ChatUsage {
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: cacheWrite },
    completion_tokens_details: { reasoning_tokens: reasoning },
    cost: 0,
  };
}

export function imageOutput(item: any): ChatImageOutput {
  return { type: "image_url", image_url: { url: `data:image/${item.output_format ?? "png"};base64,${item.result}` } };
}

export function anthropicToChat(body: any, options: ChatOutputOptions = {}): ChatCompletion {
  const content: any[] = body.content ?? [];
  const text = content.filter(b => b.type === "text").map(b => b.text).join("");
  const calls = content.filter(b => b.type === "tool_use").map(b => ({
    id: b.id, type: "function" as const, function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
  }));
  const details = options.hideReasoning ? [] : claudeReasoningDetails(content);
  const reasoning = details.flatMap(d => d.type === "reasoning.text" && d.text ? [d.text] : []).join("\n\n");
  const message: ChatMessage = {
    role: "assistant",
    content: text || null,
    ...(details.length ? { reasoning: reasoning || null, reasoning_details: details } : {}),
    ...(calls.length ? { tool_calls: calls } : {}),
  };
  return completion(body.id, body.model, PROVIDER_NAMES.anthropic, message,
    anthropicFinishReason(body.stop_reason, calls.length > 0), body.stop_reason ?? null, anthropicUsage(body.usage));
}

export function responsesToChat(body: OpenAIResponseCompleted, options: ChatOutputOptions = {}): ChatCompletion {
  const output: any[] = body.output ?? [];
  const text = output
    .flatMap(o => o.type === "message" ? o.content : [])
    .filter((c: any) => c.type === "output_text")
    .map((c: any) => c.text)
    .join("");
  const calls = output.filter(o => o.type === "function_call").map(o => ({
    id: o.call_id, type: "function" as const, function: { name: o.name, arguments: o.arguments },
  }));
  const images = output.filter(o => o.type === "image_generation_call" && o.result).map(imageOutput);
  const reasoning = options.hideReasoning ? { text: "", details: [] } : codexReasoningDetails(output);
  const message: ChatMessage = {
    role: "assistant",
    content: text || null,
    ...(reasoning.details.length ? { reasoning: reasoning.text || null, reasoning_details: reasoning.details } : {}),
    ...(calls.length ? { tool_calls: calls } : {}),
    ...(images.length ? { images } : {}),
  };
  return completion(body.id, body.model ?? "", PROVIDER_NAMES.openai, message,
    responsesFinishReason(body, calls.length > 0), responsesNativeFinishReason(body), responsesUsage(body.usage));
}

function completion(id: string, model: string, provider: string, message: ChatMessage, finish: string, nativeFinish: string | null, usage: ChatUsage): ChatCompletion {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    provider,
    choices: [{ index: 0, message, finish_reason: finish, native_finish_reason: nativeFinish }],
    usage,
  };
}
