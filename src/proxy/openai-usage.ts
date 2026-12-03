export interface OpenAIUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** Usage is still billable when a response failed or its stream was cut off. */
  incomplete?: true;
}
interface RawUsage { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } }
interface UsagePayload {
  type?: string;
  status?: string;
  usage?: RawUsage;
  response?: { usage?: RawUsage };
}

export async function readOpenAIUsage(response: Response): Promise<OpenAIUsage> {
  try {
    const text = await response.text();
    const streamed = response.headers.get("content-type")?.includes("text/event-stream");
    const values: unknown[] = streamed
      ? text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => { try { return JSON.parse(line.slice(6)); } catch { return null; } })
      : [JSON.parse(text)];
    const objects = values.filter((value): value is UsagePayload => !!value && typeof value === "object");
    const failed = objects.some(value => value.type === "error" || value.type === "response.failed" || value.status === "failed");
    const completed = !streamed || objects.some(value => value.type === "response.completed" || value.type === "response.incomplete");
    for (const object of objects.reverse()) {
      const usage = object.usage ?? object.response?.usage;
      if (usage) {
        // Same split as Anthropic: input excludes the tokens read from cache.
        const input = usage.input_tokens ?? 0;
        const cached = Math.min(usage.input_tokens_details?.cached_tokens ?? 0, input);
        return {
          inputTokens: input - cached, outputTokens: usage.output_tokens ?? 0, cacheReadTokens: cached,
          ...(failed || !completed ? { incomplete: true } : {}),
        };
      }
    }
  } catch { /* accounting must never fail the request */ }
  return { inputTokens: 0, outputTokens: 0 };
}
