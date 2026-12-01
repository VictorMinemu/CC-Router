import type { OpenAIResponseCompleted } from "./openai-responses-types.js";
import { OpenAIProtocolError, parseOpenAIFunctionArguments } from "./openai-function-call.js";
import { anthropicUsage, incompleteStopReason } from "./anthropic-compat.js";

export type AnthropicResponseContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown };

export interface AnthropicMessageResponse {
  id: string;
  type: "message";
  role: "assistant";
  model: string;
  content: AnthropicResponseContentBlock[];
  stop_reason: "end_turn" | "tool_use" | "refusal" | "max_tokens";
  stop_sequence: null;
  usage: ReturnType<typeof anthropicUsage>;
}

export function openAIResponseToAnthropicMessage(response: OpenAIResponseCompleted): AnthropicMessageResponse {
  const content: AnthropicResponseContentBlock[] = [];
  let sawRefusal = false;
  const incomplete = response.status === "incomplete";

  for (const item of response.output ?? []) {
    if (item.type === "message") {
      for (const part of item.content) {
        if (part.type === "output_text") {
          content.push({ type: "text", text: part.text });
        } else if (part.type === "refusal") {
          sawRefusal = true;
          content.push({ type: "text", text: part.refusal });
        }
      }
      continue;
    }

    if (item.type !== "function_call") continue;
    if (!item.call_id?.trim() || !item.name?.trim()) {
      throw new OpenAIProtocolError("Invalid OpenAI function call metadata");
    }

    let input: unknown;
    try {
      input = parseOpenAIFunctionArguments(item.arguments);
    } catch (error) {
      // A call cut off by the token limit has partial arguments: drop it, the stop reason says why.
      if (incomplete) continue;
      throw error;
    }
    content.push({ type: "tool_use", id: item.call_id, name: item.name, input });
  }

  return {
    id: response.id,
    type: "message",
    role: "assistant",
    model: response.model ?? "",
    content,
    stop_reason: incomplete
      ? incompleteStopReason(response.incomplete_details?.reason)
      : content.some(block => block.type === "tool_use")
        ? "tool_use"
        : sawRefusal
          ? "refusal"
          : "end_turn",
    stop_sequence: null,
    usage: anthropicUsage(response.usage),
  };
}
