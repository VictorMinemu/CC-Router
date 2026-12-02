import { parseSseLines } from "../protocol/sse.js";
import { isContextLengthError } from "../protocol/anthropic-compat.js";

export type CollectedResponse =
  | { ok: true; response: Record<string, unknown> }
  | { ok: false; status: number; type: "invalid_request_error" | "server_error"; message: string; code: string | null };

interface StreamEvent {
  type?: string;
  output_index?: number;
  item?: unknown;
  response?: { output?: unknown[]; error?: { message?: string; code?: string } | null } & Record<string, unknown>;
  message?: string;
  code?: string;
  error?: { message?: string; code?: string };
}

function failure(message: string, code: string | null | undefined): CollectedResponse {
  if (isContextLengthError(code ?? undefined, message)) {
    return { ok: false, status: 400, type: "invalid_request_error", message, code: "context_length_exceeded" };
  }
  return { ok: false, status: 502, type: "server_error", message: `OpenAI response failed: ${message}`, code: code ?? null };
}

/**
 * The ChatGPT backend always streams. A client that did not ask for a stream
 * expects the Response object, which is the final event plus the items the
 * backend streamed (it leaves `output` empty when nothing is stored).
 */
export function collectResponsesStream(text: string): CollectedResponse {
  const items = new Map<number, unknown>();
  let final: StreamEvent["response"] | undefined;

  const lines = text.endsWith("\n") ? text : `${text}\n`;
  let events: unknown[];
  try {
    events = parseSseLines(lines).events;
  } catch {
    return failure("the stream could not be parsed", null);
  }

  for (const raw of events) {
    if (typeof raw !== "object" || raw === null) continue;
    const event = raw as StreamEvent;
    switch (event.type) {
      case "response.output_item.done":
        items.set(event.output_index ?? items.size, event.item);
        break;
      case "response.completed":
      case "response.incomplete":
        final = event.response;
        break;
      case "response.failed":
        return failure(event.response?.error?.message ?? "unknown error", event.response?.error?.code);
      case "error":
        return failure(event.message ?? event.error?.message ?? "unknown error", event.code ?? event.error?.code);
      default:
        break;
    }
  }

  if (!final) return failure("the stream ended before the response completed", null);
  const output = Array.isArray(final.output) && final.output.length > 0
    ? final.output
    : [...items.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
  return { ok: true, response: { ...final, object: "response", output } };
}
