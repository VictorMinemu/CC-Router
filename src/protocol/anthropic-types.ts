/** "system" is a mid-conversation operator message, accepted by newer Claude models. */
export type AnthropicRole = "user" | "assistant" | "system";

export interface AnthropicTextBlock {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral"; ttl?: string };
}

export interface AnthropicImageBlock {
  type: "image";
  source:
    | { type: "url"; url: string }
    | { type: "base64"; media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string };
}

export interface AnthropicDocumentBlock {
  type: "document";
  title?: string;
  source:
    | { type: "base64"; media_type: string; data: string }
    | { type: "text"; media_type?: string; data: string }
    | { type: "url"; url: string }
    | { type: "content"; content: string | Array<AnthropicTextBlock | AnthropicImageBlock> };
}

export interface AnthropicToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
}

export interface AnthropicToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content?: string | Array<AnthropicTextBlock | AnthropicImageBlock | AnthropicDocumentBlock>;
  is_error?: boolean;
}

export type AnthropicContent =
  | string
  | Array<
    | AnthropicTextBlock
    | AnthropicImageBlock
    | AnthropicDocumentBlock
    | AnthropicToolUseBlock
    | AnthropicToolResultBlock
    | { type: "thinking" | "redacted_thinking"; [key: string]: unknown }
  >;

export interface AnthropicMessage {
  role: AnthropicRole;
  content: AnthropicContent;
}

export interface AnthropicTool {
  /** Absent or "custom" for client tools; Anthropic server tools carry a versioned type. */
  type?: string;
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

export interface AnthropicMessagesRequest {
  model?: string;
  max_tokens?: number;
  system?: string | AnthropicTextBlock[];
  messages: AnthropicMessage[];
  tools?: AnthropicTool[];
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  tool_choice?: { type: "auto" | "any" | "none" | "tool"; name?: string; disable_parallel_tool_use?: boolean };
  metadata?: { user_id?: string };
  stop_sequences?: string[];
  thinking?: { type?: string; budget_tokens?: number; [key: string]: unknown };
  output_config?: { effort?: string; [key: string]: unknown };
}
