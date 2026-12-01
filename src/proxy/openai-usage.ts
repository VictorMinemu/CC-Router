export interface OpenAIUsage { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheCreationTokens?: number; }
interface RawUsage { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } }
export async function readOpenAIUsage(response: Response): Promise<OpenAIUsage> {
  try {
    const text = await response.text();
    const values: unknown[] = response.headers.get("content-type")?.includes("text/event-stream")
      ? text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => { try { return JSON.parse(line.slice(6)); } catch { return null; } })
      : [JSON.parse(text)];
    for (const value of values.reverse()) {
      if (!value || typeof value !== "object") continue;
      const object = value as { usage?: RawUsage; response?: { usage?: RawUsage } };
      const usage = object.usage ?? object.response?.usage;
      if (usage) {
        // Same split as Anthropic: input excludes the tokens read from cache.
        const input = usage.input_tokens ?? 0;
        const cached = Math.min(usage.input_tokens_details?.cached_tokens ?? 0, input);
        return { inputTokens: input - cached, outputTokens: usage.output_tokens ?? 0, cacheReadTokens: cached };
      }
    }
  } catch { /* accounting must never fail the request */ }
  return { inputTokens: 0, outputTokens: 0 };
}
