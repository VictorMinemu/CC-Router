export interface OpenAIUsage { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheCreationTokens?: number; }
export async function readOpenAIUsage(response: Response): Promise<OpenAIUsage> {
  try {
    const text = await response.text();
    const values: unknown[] = response.headers.get("content-type")?.includes("text/event-stream")
      ? text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => { try { return JSON.parse(line.slice(6)); } catch { return null; } })
      : [JSON.parse(text)];
    for (const value of values.reverse()) {
      if (!value || typeof value !== "object") continue;
      const object = value as { usage?: Record<string, number>; response?: { usage?: Record<string, number> } };
      const usage = object.usage ?? object.response?.usage;
      if (usage) return { inputTokens: usage["input_tokens"] ?? 0, outputTokens: usage["output_tokens"] ?? 0 };
    }
  } catch { /* accounting must never fail the request */ }
  return { inputTokens: 0, outputTokens: 0 };
}
