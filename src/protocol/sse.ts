export interface ParsedSse {
  events: unknown[];
  remainder: string;
}

export function parseSseLines(input: string): ParsedSse {
  const lines = input.split("\n");
  const remainder = lines.pop() ?? "";
  const events: unknown[] = [];

  for (const line of lines) {
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice(6).trim();
    if (!payload || payload === "[DONE]") continue;
    events.push(JSON.parse(payload));
  }

  return { events, remainder };
}

/**
 * Anthropic SDKs dispatch on the SSE `event:` field and drop events without
 * it, so the type is repeated there whenever the payload has one.
 */
export function encodeSseEvent(event: unknown): string {
  const type = typeof event === "object" && event !== null ? (event as { type?: unknown }).type : undefined;
  const name = typeof type === "string" && /^[\w.-]+$/.test(type) ? `event: ${type}\n` : "";
  return `${name}data: ${JSON.stringify(event)}\n\n`;
}
