import { isIP } from "net";
import { parseModelRef, type ModelRoutingConfig } from "./model-ref.js";
import type { AnthropicMessagesRequest } from "./anthropic-types.js";
import type { OpenAIResponseCompleted, OpenAIResponsesRequest } from "./openai-responses-types.js";
import type { ChatCompletion, ChatCompletionRequest, ChatContentPart, ChatMessage } from "./chat-completions-types.js";

/**
 * Mandatory first system block for Claude subscription (OAuth) requests.
 * Without it Anthropic answers 429 and does not bill the subscription
 * (docs/superpowers/spikes/2026-11-30-gateway-spike-findings.md §5).
 */
export const CLAUDE_SUBSCRIPTION_SYSTEM = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

const DATA_IMAGE = /^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
const ROLES = new Set(["system", "developer", "user", "assistant", "tool"]);
const TOOL_CHOICE_MODES = new Set(["none", "auto", "required"]);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

type NamedToolChoice = { type: "function"; function: { name: string } };

// ─── Validation ──────────────────────────────────────────────────────────────

function validBase64(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  try {
    const bytes = Buffer.from(value, "base64");
    return bytes.length <= MAX_IMAGE_BYTES && bytes.toString("base64") === value;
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
 * Defence in depth for image URLs (the provider, not CC-Router, fetches them).
 * IP rules apply only to IP literals, so hostnames such as fda.gov pass.
 */
function safePublicImageUrl(value: string): boolean {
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

function validateMessage(message: ChatMessage): string | null {
  if (!message || typeof message !== "object") return "Each message must be an object";
  if (!ROLES.has(message.role)) return "Each message role must be system, developer, user, assistant, or tool";
  if (message.content !== null && typeof message.content !== "string" && !Array.isArray(message.content)) {
    return "Message content must be a string, array, or null";
  }
  if (Array.isArray(message.content) && (message.role === "system" || message.role === "developer" || message.role === "tool")) {
    return `${message.role} message content must be a string or null`;
  }
  if (message.tool_calls !== undefined && (!Array.isArray(message.tool_calls) || message.tool_calls.some(call =>
    !call || call.type !== "function" || typeof call.id !== "string"
    || typeof call.function?.name !== "string" || typeof call.function?.arguments !== "string"))) {
    return "tool_calls must contain valid function calls";
  }
  if (!Array.isArray(message.content)) return null;

  for (const part of message.content) {
    if (!part || typeof part !== "object" || !("type" in part)) return "Each content part must be a text or image_url object";
    if (part.type === "text") {
      if (typeof part.text !== "string") return "Text content parts require a string text field";
      continue;
    }
    if (part.type !== "image_url" || typeof part.image_url?.url !== "string") return "Each content part must be text or image_url";
    if (message.role !== "user") return "Image content parts are only supported in user messages";
    const url = part.image_url.url;
    if (url.startsWith("data:")) {
      const match = DATA_IMAGE.exec(url);
      if (!match || !validBase64(match[2])) return "Image data URL must contain a supported media type and valid base64 data";
    } else if (!safePublicImageUrl(url)) {
      return "Image URL must use safe public http; accepted schemes are http, https, or base64 data URL";
    }
  }
  return null;
}

export function validateChatCompletionRequest(req: ChatCompletionRequest): string | null {
  if (!req || typeof req.model !== "string" || !Array.isArray(req.messages)) return "model and messages are required";
  if (req.messages.length === 0) return "messages must contain at least one message";
  if (req.n !== undefined && req.n !== 1) return "Only n=1 is supported";
  const toolsError = validateTools(req);
  if (toolsError) return toolsError;
  for (const message of req.messages) {
    const error = validateMessage(message);
    if (error) return error;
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

// ─── Chat Completions → Anthropic Messages ───────────────────────────────────

function anthropicContent(parts: ChatContentPart[]): any[] {
  return parts.map(part => {
    if (part.type === "text") return { type: "text", text: part.text };
    const match = DATA_IMAGE.exec(part.image_url.url);
    return match
      ? { type: "image", source: { type: "base64", media_type: match[1], data: match[2] } }
      : { type: "image", source: { type: "url", url: part.image_url.url } };
  });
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
  return params;
}

function anthropicToolChoice(req: ChatCompletionRequest): AnthropicMessagesRequest["tool_choice"] {
  if (req.tool_choice === "none") return { type: "none" };
  return req.parallel_tool_calls === false ? { type: "auto", disable_parallel_tool_use: true } : { type: "auto" };
}

export function chatToAnthropic(req: ChatCompletionRequest, routing: ModelRoutingConfig = {}): AnthropicMessagesRequest {
  const clientSystem = req.messages
    .filter(m => isInstructionRole(m.role))
    .map(m => ({ type: "text" as const, text: textContent(m.content) }));
  const emulation = claudeEmulationInstructions(req).map(text => ({ type: "text" as const, text }));

  const messages = req.messages.filter(m => !isInstructionRole(m.role)).map(m => {
    if (m.role === "tool") {
      return { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: m.tool_call_id ?? "", content: textContent(m.content) }] };
    }
    const blocks: any[] = Array.isArray(m.content) ? anthropicContent(m.content) : m.content ? [{ type: "text", text: m.content }] : [];
    for (const call of m.tool_calls ?? []) {
      blocks.push({ type: "tool_use", id: call.id, name: call.function.name, input: parseArgs(call.function.arguments) });
    }
    const content = blocks.length === 1 && blocks[0].type === "text" ? blocks[0].text : blocks;
    return { role: m.role === "assistant" ? "assistant" as const : "user" as const, content };
  });

  return {
    model: parseModelRef(req.model, routing).upstreamModel,
    system: [{ type: "text", text: CLAUDE_SUBSCRIPTION_SYSTEM }, ...clientSystem, ...emulation],
    messages,
    tools: req.tools?.map(t => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters ?? { type: "object" } })),
    max_tokens: req.max_completion_tokens ?? req.max_tokens ?? 4096,
    stream: req.stream,
    temperature: req.temperature,
    top_p: req.top_p,
    ...(req.tools?.length ? { tool_choice: anthropicToolChoice(req) } : {}),
  };
}

// ─── Chat Completions → OpenAI Responses (Codex) ─────────────────────────────

function responsesContent(message: ChatMessage): any[] {
  const textType = message.role === "assistant" ? "output_text" : "input_text";
  if (typeof message.content === "string" || message.content === null) {
    return [{ type: textType, text: message.content ?? "" }];
  }
  return message.content.map(part => part.type === "text"
    ? { type: textType, text: part.text }
    : { type: "input_image", image_url: part.image_url.url, ...(part.image_url.detail ? { detail: part.image_url.detail } : {}) });
}

function responsesFormat(req: ChatCompletionRequest): NonNullable<OpenAIResponsesRequest["text"]>["format"] | undefined {
  const format = req.response_format;
  if (!format) return undefined;
  if (format.type === "json_schema") {
    return { type: "json_schema", name: format.json_schema?.name, schema: format.json_schema?.schema, strict: format.json_schema?.strict };
  }
  return { type: format.type };
}

export function chatToResponses(req: ChatCompletionRequest, routing: ModelRoutingConfig = {}): OpenAIResponsesRequest {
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
    input.push({ role: m.role, content: responsesContent(m) });
    for (const call of m.tool_calls ?? []) {
      input.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments });
    }
  }

  const named = namedToolChoice(req);
  const toolChoice = named
    ? { type: "function" as const, name: named.function.name }
    : (req.tool_choice ?? undefined) as OpenAIResponsesRequest["tool_choice"];
  const format = responsesFormat(req);

  return {
    model: parseModelRef(req.model, routing).upstreamModel,
    instructions,
    input,
    tools: req.tools?.map(t => ({ type: "function", name: t.function.name, description: t.function.description, parameters: t.function.parameters ?? { type: "object" } })),
    max_output_tokens: req.max_completion_tokens ?? req.max_tokens,
    stream: req.stream,
    tool_choice: toolChoice,
    parallel_tool_calls: req.parallel_tool_calls,
    ...(format ? { text: { format } } : {}),
  };
}

// ─── Provider responses → Chat Completions ───────────────────────────────────

function anthropicFinishReason(stopReason: string | undefined, hasCalls: boolean): string {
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

export function anthropicToChat(body: any): ChatCompletion {
  const content: any[] = body.content ?? [];
  const text = content.filter(b => b.type === "text").map(b => b.text).join("");
  const calls = content.filter(b => b.type === "tool_use").map(b => ({
    id: b.id, type: "function" as const, function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
  }));
  return completion(
    body.id, body.model,
    { role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) },
    anthropicFinishReason(body.stop_reason, calls.length > 0),
    body.usage?.input_tokens ?? 0, body.usage?.output_tokens ?? 0,
  );
}

export function responsesToChat(body: OpenAIResponseCompleted): ChatCompletion {
  const output: any[] = body.output ?? [];
  const text = output
    .flatMap(o => o.type === "message" ? o.content : [])
    .filter((c: any) => c.type === "output_text")
    .map((c: any) => c.text)
    .join("");
  const calls = output.filter(o => o.type === "function_call").map(o => ({
    id: o.call_id, type: "function" as const, function: { name: o.name, arguments: o.arguments },
  }));
  return completion(
    body.id, body.model ?? "",
    { role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) },
    responsesFinishReason(body, calls.length > 0),
    body.usage?.input_tokens ?? 0, body.usage?.output_tokens ?? 0,
  );
}

function completion(id: string, model: string, message: ChatMessage, finish: string, prompt: number, output: number): ChatCompletion {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finish }],
    usage: { prompt_tokens: prompt, completion_tokens: output, total_tokens: prompt + output },
  };
}
