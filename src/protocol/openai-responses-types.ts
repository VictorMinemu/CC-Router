export type OpenAIInputRole = "system" | "user" | "assistant" | "tool";

export interface OpenAIInputText {
  type: "input_text";
  text: string;
}

export interface OpenAIOutputText {
  type: "output_text";
  text: string;
}

export interface OpenAIInputImage {
  type: "input_image";
  image_url: string;
  detail?: "auto" | "low" | "high";
}

export interface OpenAIRefusal {
  type: "refusal";
  refusal: string;
}

export interface OpenAIFunctionCall {
  type: "function_call";
  id?: string;
  call_id: string;
  name: string;
  arguments: string;
}

export interface OpenAIFunctionCallOutput {
  type: "function_call_output";
  call_id: string;
  output: string;
}

export interface OpenAIInputFile {
  type: "input_file";
  filename?: string;
  file_data?: string;
  file_url?: string;
}

export type OpenAIInputContent = OpenAIInputText | OpenAIInputImage | OpenAIOutputText | OpenAIInputFile;

export interface OpenAIInputMessage {
  role: OpenAIInputRole;
  content: OpenAIInputContent[];
}

export interface OpenAIReasoningItem {
  type: "reasoning";
  id?: string;
  summary: Array<{ type: "summary_text"; text: string }>;
  encrypted_content?: string;
}

// Responses function calls and their outputs are top-level input items.
export type OpenAIInputItem = OpenAIInputMessage | OpenAIFunctionCall | OpenAIFunctionCallOutput;

export interface OpenAIFunctionTool {
  type: "function";
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
}

export interface OpenAIImageGenerationTool {
  type: "image_generation";
  model?: string;
  quality?: string;
  size?: string;
  background?: string;
  output_format?: string;
  partial_images?: number;
}

export type OpenAITool = OpenAIFunctionTool;

export interface OpenAIResponsesRequest {
  model: string;
  instructions?: string;
  input: OpenAIInputItem[];
  tools?: OpenAITool[];
  max_output_tokens?: number;
  stream?: boolean;
  store?: boolean;
  tool_choice?: "none" | "auto" | "required" | { type: "function"; name: string } | { type: "image_generation" };
  parallel_tool_calls?: boolean;
  reasoning?: { effort?: string; summary?: "auto" | "concise" | "detailed" };
  include?: string[];
  text?: { format: { type: "text" | "json_object" | "json_schema"; name?: string; schema?: Record<string, unknown>; strict?: boolean } };
}

export interface OpenAIResponseOutputMessage {
  type: "message";
  role?: "assistant";
  content: Array<OpenAIOutputText | OpenAIRefusal>;
}

export type OpenAIResponseOutputItem = OpenAIResponseOutputMessage | OpenAIFunctionCall;

export interface OpenAIResponseCompleted {
  id: string;
  model?: string;
  status?: "completed" | "incomplete" | "failed" | "in_progress";
  incomplete_details?: { reason?: string } | null;
  output?: OpenAIResponseOutputItem[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    output_tokens_details?: { reasoning_tokens?: number };
  };
}
