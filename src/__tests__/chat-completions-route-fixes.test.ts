import express from "express";
import { createServer } from "http";
import { describe, expect, it, vi } from "vitest";
import { mountChatCompletionsRoute } from "../proxy/chat-completions-route.js";

const anthropicAccount: any = { id: "a", tokens: { accessToken: "ant" } };
const openAIAccount: any = { id: "o", accessToken: "oa", enabled: true };
const hello = [{ role: "user", content: "hello" }];
const clockTool = { type: "function", function: { name: "clock", parameters: { type: "object" } } };

async function call(options: any, body: unknown): Promise<globalThis.Response & { text(): Promise<string> }> {
  const app = express();
  mountChatCompletionsRoute(app, options);
  const server = createServer(app);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return Object.assign(res, { text: async () => text, json: async () => JSON.parse(text) });
  } finally {
    await new Promise<void>(r => server.close(() => r()));
  }
}

function sse(events: unknown[]): globalThis.Response {
  const body = events.map(e => `data: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function chunks(text: string): any[] {
  return text.split("\n\n")
    .filter(l => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map(l => JSON.parse(l.slice(6)));
}

function toolCallIndexes(text: string): number[] {
  return chunks(text).flatMap(c => c.choices?.[0]?.delta?.tool_calls ?? []).filter((t: any) => t.id).map((t: any) => t.index);
}

describe("model aliases reach the provider", () => {
  it("sends the configured default model for openai/default", async () => {
    const forwardOpenAI = vi.fn(async () => sse([{ type: "response.completed", response: { id: "r", output: [], usage: {} } }]));
    await call({
      getAnthropicAccount: () => null, getOpenAIAccount: () => openAIAccount, forwardOpenAI,
      modelRouting: { openAIDefaultModel: "gpt-5.5" },
    }, { model: "openai/default", messages: hello });
    expect((forwardOpenAI.mock.calls[0] as any)[0].body.model).toBe("gpt-5.5");
  });
});

describe("streamed tool call indexes start at 0 and are sequential", () => {
  it("numbers Claude tool calls independently of text blocks", async () => {
    const forwardAnthropic = async () => sse([
      { type: "message_start", message: { usage: { input_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checking" } },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "clock" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t2", name: "clock" } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{}" } },
      { type: "message_stop" },
    ]);
    const res = await call({ getAnthropicAccount: () => anthropicAccount, getOpenAIAccount: () => null, forwardAnthropic },
      { model: "anthropic/claude", stream: true, messages: hello, tools: [clockTool] });
    const text = await res.text();
    expect(toolCallIndexes(text)).toEqual([0, 1]);
    const argDeltas = chunks(text).flatMap(c => c.choices?.[0]?.delta?.tool_calls ?? []).filter((t: any) => !t.id);
    expect(argDeltas.map((t: any) => t.index)).toEqual([0, 1]);
  });

  it("numbers Codex tool calls independently of reasoning and message items", async () => {
    const forwardOpenAI = async () => sse([
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning" } },
      { type: "response.output_item.added", output_index: 1, item: { type: "function_call", call_id: "c1", name: "clock", arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index: 1, delta: "{}" },
      { type: "response.completed", response: { id: "r", output: [], usage: {} } },
    ]);
    const res = await call({ getAnthropicAccount: () => null, getOpenAIAccount: () => openAIAccount, forwardOpenAI },
      { model: "openai/gpt-5", stream: true, messages: hello, tools: [clockTool] });
    const text = await res.text();
    expect(toolCallIndexes(text)).toEqual([0]);
    const argDeltas = chunks(text).flatMap(c => c.choices?.[0]?.delta?.tool_calls ?? []).filter((t: any) => !t.id);
    expect(argDeltas.map((t: any) => t.index)).toEqual([0]);
  });
});

describe("Codex responses cut off by the token limit", () => {
  const incomplete = { type: "response.incomplete", response: { id: "r", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "message", content: [{ type: "output_text", text: "Hel" }] }], usage: { input_tokens: 3, output_tokens: 2 } } };

  it("finish a stream with finish_reason length instead of an error", async () => {
    const forwardOpenAI = async () => sse([{ type: "response.output_text.delta", delta: "Hel" }, incomplete]);
    const res = await call({ getAnthropicAccount: () => null, getOpenAIAccount: () => openAIAccount, forwardOpenAI },
      { model: "openai/gpt-5", stream: true, max_tokens: 2, messages: hello });
    const all = chunks(await res.text());
    expect(all.some(c => c.error)).toBe(false);
    expect(all.at(-1).choices[0].finish_reason).toBe("length");
  });

  it("return the partial text with finish_reason length when not streaming", async () => {
    const forwardOpenAI = async () => sse([incomplete]);
    const res = await call({ getAnthropicAccount: () => null, getOpenAIAccount: () => openAIAccount, forwardOpenAI },
      { model: "openai/gpt-5", max_tokens: 2, messages: hello });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.choices[0]).toMatchObject({ finish_reason: "length", message: { content: "Hel" } });
  });
});

describe("Claude account health", () => {
  it("reports rate limits so the pool can cool the account down", async () => {
    const onAnthropicStatus = vi.fn();
    const forwardAnthropic = async () => new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429, headers: { "retry-after": "120" } });
    await call({ getAnthropicAccount: () => anthropicAccount, getOpenAIAccount: () => null, forwardAnthropic, onAnthropicStatus },
      { model: "anthropic/claude", messages: hello });
    expect(onAnthropicStatus).toHaveBeenCalledWith(anthropicAccount, 429, expect.objectContaining({ retryAfterSeconds: 120 }));
  });

  it("reports successful responses too, with their rate-limit headers", async () => {
    const onAnthropicStatus = vi.fn();
    const forwardAnthropic = async () => new Response(JSON.stringify({ id: "m", model: "c", content: [], stop_reason: "end_turn", usage: {} }),
      { status: 200, headers: { "content-type": "application/json", "anthropic-ratelimit-unified-status": "allowed" } });
    await call({ getAnthropicAccount: () => anthropicAccount, getOpenAIAccount: () => null, forwardAnthropic, onAnthropicStatus },
      { model: "anthropic/claude", messages: hello });
    expect(onAnthropicStatus).toHaveBeenCalledWith(anthropicAccount, 200, expect.objectContaining({ headers: expect.objectContaining({ "anthropic-ratelimit-unified-status": "allowed" }) }));
  });
});

describe("Claude usage includes prompt-cache tokens", () => {
  it("reports cache read and creation tokens from the stream", async () => {
    const onUsage = vi.fn();
    const forwardAnthropic = async () => sse([
      { type: "message_start", message: { usage: { input_tokens: 5, cache_read_input_tokens: 40, cache_creation_input_tokens: 7 } } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ]);
    await call({ getAnthropicAccount: () => anthropicAccount, getOpenAIAccount: () => null, forwardAnthropic, onUsage },
      { model: "anthropic/claude", stream: true, messages: hello });
    expect(onUsage.mock.calls[0][1].usage).toEqual({ inputTokens: 5, outputTokens: 2, cacheReadTokens: 40, cacheCreationTokens: 7 });
  });
});

describe("emulated parameters are declared", () => {
  it("sets x-cc-router-emulated-params for Claude", async () => {
    const forwardAnthropic = async () => new Response(JSON.stringify({ id: "m", model: "c", content: [{ type: "text", text: "{}" }], stop_reason: "end_turn", usage: {} }), { headers: { "content-type": "application/json" } });
    const res = await call({ getAnthropicAccount: () => anthropicAccount, getOpenAIAccount: () => null, forwardAnthropic },
      { model: "anthropic/claude", messages: hello, response_format: { type: "json_object" } });
    expect(res.headers.get("x-cc-router-emulated-params")).toBe("response_format");
  });
});
