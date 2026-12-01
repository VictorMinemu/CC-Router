export interface CacheControl {
  type: "ephemeral";
  ttl?: string;
}

export interface ChatTextPart {
  type: "text";
  text: string;
  /** OpenRouter extension: Anthropic prompt-cache breakpoint. */
  cache_control?: CacheControl;
}

export interface ChatImagePart {
  type: "image_url";
  image_url: { url: string; detail?: "auto" | "low" | "high" };
}

/** OpenAI / OpenRouter file part: PDFs and plain-text documents. */
export interface ChatFilePart {
  type: "file";
  file: { filename?: string; file_data?: string; file_id?: string };
}

export type ChatContentPart = ChatTextPart | ChatImagePart | ChatFilePart;

/**
 * OpenRouter reasoning blocks. They are returned with assistant messages and
 * may be sent back on later turns so the provider can continue its reasoning.
 */
export type ReasoningDetail =
  | { type: "reasoning.text"; text: string; signature?: string | null; format?: string; index?: number; id?: string | null }
  | { type: "reasoning.summary"; summary: string; format?: string; index?: number; id?: string | null }
  | { type: "reasoning.encrypted"; data: string; format?: string; index?: number; id?: string | null };

export interface ChatImageOutput {
  type: "image_url";
  image_url: { url: string };
}

export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content: string | ChatContentPart[] | null;
  tool_call_id?: string;
  tool_calls?: ChatToolCall[];
  reasoning?: string | null;
  reasoning_details?: ReasoningDetail[];
  images?: ChatImageOutput[];
}

export interface ChatTool {
  type: "function";
  function: { name: string; description?: string; parameters: Record<string, unknown> };
}

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** OpenRouter `reasoning` request parameter. */
export interface ReasoningConfig {
  effort?: ReasoningEffort;
  max_tokens?: number;
  exclude?: boolean;
  enabled?: boolean;
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ChatTool[];
  tool_choice?: "none" | "auto" | "required" | { type: "function"; function: { name: string } };
  parallel_tool_calls?: boolean;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  n?: number;
  stop?: string | string[] | null;
  response_format?: {
    type: "text" | "json_object" | "json_schema";
    json_schema?: { name: string; schema: Record<string, unknown>; strict?: boolean };
  };
  /** OpenRouter reasoning control. */
  reasoning?: ReasoningConfig;
  /** OpenAI-style shorthand for reasoning.effort. */
  reasoning_effort?: ReasoningEffort;
  /** Legacy OpenRouter switch: false hides reasoning text. */
  include_reasoning?: boolean;
  /** OpenRouter output modalities; "image" enables image generation in chat. */
  modalities?: Array<"text" | "image">;
  /** OpenRouter usage accounting switch; usage is always returned anyway. */
  usage?: { include?: boolean };
}

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details: { cached_tokens: number; cache_write_tokens: number };
  completion_tokens_details: { reasoning_tokens: number; image_tokens?: number };
  /** Subscription traffic has no per-request price. */
  cost: number;
}

export interface ChatCompletion {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  provider: string;
  choices: Array<{ index: number; message: ChatMessage; finish_reason: string | null; native_finish_reason: string | null }>;
  usage: ChatUsage;
}
