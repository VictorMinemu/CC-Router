import type {
  AnthropicContent,
  AnthropicDocumentBlock,
  AnthropicImageBlock,
  AnthropicMessagesRequest,
  AnthropicRole,
} from "./anthropic-types.js";
import type { OpenAIInputContent, OpenAIInputItem, OpenAIResponsesRequest } from "./openai-responses-types.js";
import { parseModelRef } from "./model-ref.js";
import type { ModelRoutingConfig } from "./model-ref.js";

function stringifySystem(system: AnthropicMessagesRequest["system"]): string | undefined {
  if (system === undefined) return undefined;
  if (typeof system === "string") return system;
  return system.map(block => block.text).join("\n");
}

function imagePart(block: AnthropicImageBlock): OpenAIInputContent {
  return {
    type: "input_image",
    image_url: block.source.type === "url"
      ? block.source.url
      : `data:${block.source.media_type};base64,${block.source.data}`,
  };
}

function documentParts(block: AnthropicDocumentBlock): OpenAIInputContent[] {
  const title = block.title ? `${block.title}\n` : "";
  const source = block.source;
  if (source.type === "text") return [{ type: "input_text", text: title + source.data }];
  if (source.type === "url") return [{ type: "input_file", file_url: source.url }];
  if (source.type === "content") {
    if (typeof source.content === "string") return [{ type: "input_text", text: title + source.content }];
    return source.content.map(part => part.type === "text" ? { type: "input_text", text: part.text } : imagePart(part));
  }
  return [{
    type: "input_file",
    filename: block.title || (source.media_type === "application/pdf" ? "document.pdf" : "document"),
    file_data: `data:${source.media_type};base64,${source.data}`,
  }];
}

function messageToOpenAIItems(role: AnthropicRole, content: AnthropicContent): OpenAIInputItem[] {
  const textType = role === "assistant" ? "output_text" as const : "input_text" as const;
  if (typeof content === "string") {
    return [{ role, content: [{ type: textType, text: content }] }];
  }

  const items: OpenAIInputItem[] = [];
  let pendingContent: OpenAIInputContent[] = [];
  const flushText = () => {
    if (pendingContent.length === 0) return;
    items.push({ role, content: pendingContent });
    pendingContent = [];
  };

  for (const block of content) {
    if (block.type === "text") {
      pendingContent.push({ type: textType, text: block.text });
      continue;
    }
    if (block.type === "image") {
      if (role !== "assistant") pendingContent.push(imagePart(block));
      continue;
    }
    if (block.type === "document") {
      if (role !== "assistant") pendingContent.push(...documentParts(block));
      continue;
    }
    // Thinking blocks come from Claude; an OpenAI model cannot read them.
    if (block.type === "thinking" || block.type === "redacted_thinking") continue;

    flushText();
    if (block.type === "tool_use") {
      items.push({
        type: "function_call",
        call_id: block.id,
        name: block.name,
        arguments: JSON.stringify(block.input ?? {}),
      });
      continue;
    }

    if (block.type === "tool_result") {
      const parts = typeof block.content === "string" || block.content === undefined
        ? [{ type: "text" as const, text: block.content ?? "" }]
        : block.content;
      const text = parts.filter(part => part.type === "text").map(part => part.text).join("\n");
      items.push({
        type: "function_call_output",
        call_id: block.tool_use_id,
        output: block.is_error ? `Error: ${text}` : text,
      });
      // A function output is text only: images and documents a tool returned
      // (a screenshot, a file read) follow it as user content.
      for (const part of parts) {
        if (part.type === "image") pendingContent.push(imagePart(part));
        else if (part.type === "document") pendingContent.push(...documentParts(part));
      }
    }
  }

  flushText();
  return items;
}

function toolChoice(req: AnthropicMessagesRequest): Pick<OpenAIResponsesRequest, "tool_choice" | "parallel_tool_calls"> {
  const choice = req.tool_choice;
  if (!choice) return {};
  const parallel = choice.disable_parallel_tool_use ? { parallel_tool_calls: false } : {};
  if (choice.type === "any") return { tool_choice: "required", ...parallel };
  if (choice.type === "none") return { tool_choice: "none" };
  if (choice.type === "tool" && choice.name) return { tool_choice: { type: "function", name: choice.name }, ...parallel };
  return { tool_choice: "auto", ...parallel };
}

const CODEX_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

/** Claude's effort and thinking settings, as a Codex reasoning effort. */
function reasoning(req: AnthropicMessagesRequest): Pick<OpenAIResponsesRequest, "reasoning"> {
  const effort = req.output_config?.effort;
  if (typeof effort === "string" && CODEX_EFFORTS.has(effort)) return { reasoning: { effort } };
  if (req.thinking?.type === "disabled") return { reasoning: { effort: "none" } };
  const budget = req.thinking?.budget_tokens;
  if (req.thinking?.type === "enabled" && typeof budget === "number") {
    return { reasoning: { effort: budget <= 2048 ? "low" : budget <= 8192 ? "medium" : "high" } };
  }
  return {};
}

export function anthropicToOpenAIResponses(
  req: AnthropicMessagesRequest,
  modelRouting: ModelRoutingConfig = {},
): OpenAIResponsesRequest {
  const parsed = parseModelRef(req.model, modelRouting);
  return {
    model: parsed.upstreamModel,
    instructions: stringifySystem(req.system),
    input: req.messages.flatMap(message => messageToOpenAIItems(message.role, message.content)),
    tools: req.tools?.map(tool => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema,
    })),
    ...(req.tools?.length ? toolChoice(req) : {}),
    ...reasoning(req),
    max_output_tokens: req.max_tokens,
    stream: req.stream,
  };
}
