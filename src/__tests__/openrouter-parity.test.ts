import express from "express";
import { createServer } from "http";
import { describe, expect, it, vi } from "vitest";
import {
  anthropicToChat,
  chatToAnthropic,
  chatToResponses,
  claudeEmulatedParams,
  responsesToChat,
  validateChatCompletionRequest,
} from "../protocol/chat-completions.js";
import type { ChatCompletionRequest } from "../protocol/chat-completions-types.js";
import { parseModelRef } from "../protocol/model-ref.js";
import { claudeBudgetFallback } from "../protocol/reasoning.js";
import { StopMatcher, truncateAtStop } from "../protocol/stop-matcher.js";
import { mountChatCompletionsRoute } from "../proxy/chat-completions-route.js";

const anthropicAccount: any = { id: "a", tokens: { accessToken: "ant" } };
const openAIAccount: any = { id: "o", accessToken: "oa", enabled: true };
const hello = [{ role: "user" as const, content: "hello" }];
const PDF = "data:application/pdf;base64,JVBERi0xLjQK";

function req(extra: Partial<ChatCompletionRequest>): ChatCompletionRequest {
  return { model: "anthropic/claude-sonnet-5-5", messages: hello, ...extra } as ChatCompletionRequest;
}

async function call(options: any, body: unknown) {
  const app = express();
  mountChatCompletionsRoute(app, options);
  const server = createServer(app);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: () => JSON.parse(text) };
  } finally {
    await new Promise<void>(r => server.close(() => r()));
  }
}

function sse(events: unknown[]): Response {
  return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

function chunks(text: string): any[] {
  return text.split("\n\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6)));
}

const contentOf = (text: string) => chunks(text).map(c => c.choices?.[0]?.delta?.content ?? "").join("");
const codexDone = (usage = { input_tokens: 3, output_tokens: 4 }) => ({ type: "response.completed", response: { id: "r", status: "completed", output: [], usage } });
const openAIOptions = (forwardOpenAI: any, extra = {}) => ({ getAnthropicAccount: () => null, getOpenAIAccount: () => openAIAccount, forwardOpenAI, ...extra });
const claudeOptions = (forwardAnthropic: any, extra = {}) => ({ getAnthropicAccount: () => anthropicAccount, getOpenAIAccount: () => null, forwardAnthropic, ...extra });

describe("1. OpenRouter model ids", () => {
  it("accepts Claude versions written with dots", () => {
    expect(parseModelRef("anthropic/claude-sonnet-4.6").upstreamModel).toBe("claude-sonnet-4-6");
    expect(parseModelRef("anthropic/claude-opus-4.5-20251101").upstreamModel).toBe("claude-opus-4-5-20251101");
    expect(parseModelRef("claude-haiku-4.5").upstreamModel).toBe("claude-haiku-4-5");
  });

  it("leaves OpenAI ids and configured aliases alone", () => {
    expect(parseModelRef("openai/gpt-5.6-luna").upstreamModel).toBe("gpt-5.6-luna");
    expect(parseModelRef("anthropic/claude-sonnet-4.6", { anthropicAliases: { "claude-sonnet-4.6": "custom" } }).upstreamModel).toBe("custom");
  });
});

describe("2. stop sequences", () => {
  it("holds back text that may start a stop sequence", () => {
    const m = new StopMatcher(["END"]);
    expect(m.push("abc E")).toBe("abc ");
    expect(m.push("N")).toBe("");
    expect(m.push("D tail")).toBe("");
    expect(m.stopped).toBe(true);
  });

  it("releases held text that turns out not to be a stop", () => {
    const m = new StopMatcher(["END"]);
    expect(m.push("x E")).toBe("x ");
    expect(m.push("ND!")).toBe("");
    const other = new StopMatcher(["END"]);
    expect(other.push("x E")).toBe("x ");
    expect(other.push("nd")).toBe("End");
    expect(other.flush()).toBe("");
  });

  it("cuts at the earliest stop", () => {
    expect(truncateAtStop("one two three", ["three", "two"])).toEqual({ text: "one ", stopped: true });
  });

  it("sends non-whitespace stops to Claude natively and emulates whitespace ones", () => {
    const out = chatToAnthropic(req({ stop: ["\n", "STOP"] }));
    expect(out.stop_sequences).toEqual(["STOP"]);
    expect(claudeEmulatedParams(req({ stop: "\n" }))).toEqual(["stop"]);
    expect(claudeEmulatedParams(req({ stop: "STOP" }))).toEqual([]);
  });

  it("rejects malformed stop values", () => {
    expect(validateChatCompletionRequest(req({ stop: [1] as never }))).toMatch(/stop/);
  });

  it("stops a Codex stream, ends the client early and still records usage", async () => {
    const onUsage = vi.fn();
    const forward = async () => sse([
      { type: "response.output_text.delta", delta: "1\n2\n" },
      { type: "response.output_text.delta", delta: "3\n4" },
      codexDone(),
    ]);
    const res = await call(openAIOptions(forward, { onUsage }), { model: "openai/gpt-5", stream: true, stop: ["3"], messages: hello });
    expect(res.headers.get("x-cc-router-emulated-params")).toBe("stop");
    expect(contentOf(res.text)).toBe("1\n2\n");
    expect(chunks(res.text).at(-1).choices[0].finish_reason).toBe("stop");
    await vi.waitFor(() => expect(onUsage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ usage: { inputTokens: 3, outputTokens: 4 } })));
  });

  it("truncates a non-streamed Codex answer and drops what came after", async () => {
    const forward = async () => sse([{ type: "response.completed", response: { id: "r", status: "completed", usage: {}, output: [
      { type: "message", content: [{ type: "output_text", text: "alpha STOP beta" }] },
      { type: "function_call", call_id: "c", name: "f", arguments: "{}" },
    ] } }]);
    const res = await call(openAIOptions(forward), { model: "openai/gpt-5", stop: "STOP", messages: hello });
    expect(res.json().choices[0]).toMatchObject({ message: { content: "alpha " }, finish_reason: "stop" });
    expect(res.json().choices[0].message.tool_calls).toBeUndefined();
  });

  it("emulates a newline stop on a Claude stream", async () => {
    const forward = async () => sse([
      { type: "message_start", message: { usage: { input_tokens: 1 } } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "first line\nsecond" } },
      { type: "message_stop" },
    ]);
    const res = await call(claudeOptions(forward), { model: "anthropic/claude", stream: true, stop: "\n", messages: hello });
    expect(contentOf(res.text)).toBe("first line");
  });
});

describe("3. reasoning", () => {
  it("maps an effort to adaptive thinking on Claude and drops sampling params", () => {
    const out: any = chatToAnthropic(req({ reasoning: { effort: "high" }, temperature: 0.2 }));
    expect(out.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(out.output_config).toEqual({ effort: "high" });
    expect(out.max_tokens).toBe(16000);
    expect(out.temperature).toBeUndefined();
  });

  it("maps a token budget to budgeted thinking with room for the answer", () => {
    const out: any = chatToAnthropic(req({ reasoning: { max_tokens: 3000 }, max_tokens: 500 }));
    expect(out.thinking).toEqual({ type: "enabled", budget_tokens: 3000, display: "summarized" });
    expect(out.max_tokens).toBe(3500);
  });

  it("understands the shorthands and the off switches", () => {
    expect((chatToAnthropic(req({ reasoning_effort: "minimal" })) as any).output_config).toEqual({ effort: "low" });
    expect((chatToAnthropic(req({ reasoning: { effort: "none" } })) as any).thinking).toBeUndefined();
    expect((chatToAnthropic(req({ reasoning: { enabled: false } })) as any).thinking).toBeUndefined();
    expect((chatToAnthropic(req({ reasoning: { effort: "low", exclude: true } })) as any).thinking).toEqual({ type: "adaptive" });
    expect(validateChatCompletionRequest(req({ reasoning: { effort: "huge" as never } }))).toMatch(/effort/);
  });

  it("rewrites adaptive thinking to a budget for older models", () => {
    const body = claudeBudgetFallback({ thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "low" }, max_tokens: 16000 }, undefined);
    expect(body).toEqual({ thinking: { type: "enabled", budget_tokens: 2048, display: "summarized" }, max_tokens: 16000 });
  });

  it("retries once with a budget when the model has no adaptive thinking", async () => {
    const forward = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "adaptive thinking is not supported on this model" } }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "m", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: {} }), { headers: { "content-type": "application/json" } }));
    const res = await call(claudeOptions(forward), { model: "anthropic/claude-haiku-4-5", reasoning: { effort: "medium" }, messages: hello });
    expect(res.status).toBe(200);
    expect(forward).toHaveBeenCalledTimes(2);
    expect(forward.mock.calls[1][0].body.thinking).toMatchObject({ type: "enabled", budget_tokens: 8192 });
  });

  it("maps reasoning to Codex effort levels and asks for summaries", () => {
    expect(chatToResponses(req({ model: "openai/gpt-5", reasoning: { effort: "minimal" } }))).toMatchObject({
      reasoning: { effort: "low", summary: "auto" }, include: ["reasoning.encrypted_content"],
    });
    expect(chatToResponses(req({ model: "openai/gpt-5", reasoning_effort: "none" })).reasoning).toEqual({ effort: "none" });
    expect(chatToResponses(req({ model: "openai/gpt-5" })).reasoning).toBeUndefined();
  });

  it("returns Claude thinking as reasoning and reasoning_details", () => {
    const body = { id: "m", content: [{ type: "thinking", thinking: "Let me think", signature: "sig" }, { type: "text", text: "42" }], stop_reason: "end_turn", usage: {} };
    expect(anthropicToChat(body).choices[0].message).toMatchObject({
      content: "42", reasoning: "Let me think",
      reasoning_details: [{ type: "reasoning.text", text: "Let me think", signature: "sig", format: "anthropic-claude-v1", index: 0 }],
    });
    expect(anthropicToChat(body, { hideReasoning: true }).choices[0].message.reasoning_details).toBeUndefined();
  });

  it("returns Codex reasoning summaries and encrypted reasoning", () => {
    const out = responsesToChat({ id: "r", output: [
      { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Plan" }], encrypted_content: "enc" },
      { type: "message", content: [{ type: "output_text", text: "done" }] },
    ] } as never);
    expect(out.choices[0].message).toMatchObject({
      reasoning: "Plan",
      reasoning_details: [
        { type: "reasoning.summary", summary: "Plan", format: "openai-responses-v1", id: "rs_1" },
        { type: "reasoning.encrypted", data: "enc", format: "openai-responses-v1", id: "rs_1" },
      ],
    });
  });

  it("sends reasoning_details back to the provider that produced them", () => {
    const history = [
      { role: "user" as const, content: "q" },
      { role: "assistant" as const, content: "a", reasoning_details: [
        { type: "reasoning.text" as const, text: "t", signature: "sig", format: "anthropic-claude-v1" },
        { type: "reasoning.encrypted" as const, data: "enc", id: "rs_1", format: "openai-responses-v1" },
      ] },
      { role: "user" as const, content: "next" },
    ];
    const claude: any = chatToAnthropic(req({ messages: history, reasoning: { effort: "low" } }));
    expect(claude.messages[1].content[0]).toEqual({ type: "thinking", thinking: "t", signature: "sig" });
    const codex: any = chatToResponses(req({ model: "openai/gpt-5", messages: history }));
    expect(codex.input[1]).toEqual({ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc" });
  });

  it("streams Claude thinking and Codex summaries as delta.reasoning", async () => {
    const claude = async () => sse([
      { type: "message_start", message: { usage: { input_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "ok" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5, output_tokens_details: { thinking_tokens: 3 } } },
      { type: "message_stop" },
    ]);
    const a = chunks((await call(claudeOptions(claude), { model: "anthropic/claude", stream: true, reasoning: { effort: "low" }, stream_options: { include_usage: true }, messages: hello })).text);
    expect(a.map(c => c.choices[0]?.delta?.reasoning ?? "").join("")).toBe("hmm");
    expect(a.flatMap(c => c.choices[0]?.delta?.reasoning_details ?? []).find((d: any) => d.signature)).toMatchObject({ signature: "sig", index: 0 });
    expect(a.at(-1).usage.completion_tokens_details.reasoning_tokens).toBe(3);

    const codex = async () => sse([
      { type: "response.reasoning_summary_text.delta", item_id: "rs", summary_index: 0, delta: "plan" },
      { type: "response.output_text.delta", delta: "ok" },
      codexDone(),
    ]);
    const o = chunks((await call(openAIOptions(codex), { model: "openai/gpt-5", stream: true, reasoning: { effort: "low" }, messages: hello })).text);
    expect(o.map(c => c.choices[0]?.delta?.reasoning ?? "").join("")).toBe("plan");
  });
});

describe("4. image generation through chat completions", () => {
  it("adds the image tool and forces it on openai models", () => {
    const out: any = chatToResponses(req({ model: "openai/gpt-6.2-sol", modalities: ["image", "text"] }));
    expect(out.tools).toEqual([{ type: "image_generation", model: "gpt-image-2.5-flare", output_format: "png" }]);
    expect(out.tool_choice).toEqual({ type: "image_generation" });
  });

  it("treats an image model id as the image tool's model", () => {
    const out: any = chatToResponses(req({ model: "openai/gpt-image-2.5-flare", modalities: ["image"] }), { openAIDefaultModel: "gpt-6.2-sol" });
    expect(out.model).toBe("gpt-6.2-sol");
    expect(out.tools[0].model).toBe("gpt-image-2.5-flare");
  });

  it("rejects image output on Claude", () => {
    expect(validateChatCompletionRequest(req({ modalities: ["image"] }))).toMatch(/openai/);
  });

  it("returns images in message.images and delta.images", async () => {
    const imageItem = { type: "image_generation_call", result: "QUJD", output_format: "png" };
    const forward = async () => sse([
      { type: "response.output_item.done", item: imageItem },
      { type: "response.output_text.delta", delta: "Here it is" },
      { type: "response.completed", response: { id: "r", status: "completed", usage: {}, output: [imageItem, { type: "message", content: [{ type: "output_text", text: "Here it is" }] }] } },
    ]);
    const body = { model: "openai/gpt-6.2-sol", modalities: ["image", "text"], messages: hello };
    const plain = await call(openAIOptions(forward), body);
    expect(plain.json().choices[0].message.images).toEqual([{ type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }]);
    const streamed = chunks((await call(openAIOptions(forward), { ...body, stream: true })).text);
    expect(streamed.flatMap(c => c.choices[0]?.delta?.images ?? [])).toHaveLength(1);
  });
});

describe("5. files and unsupported media", () => {
  const withPart = (part: unknown, model = "anthropic/claude") => req({ model, messages: [{ role: "user", content: [part as never, { type: "text", text: "read" }] }] });

  it("accepts PDFs and text files, and refuses what no subscription can read", () => {
    expect(validateChatCompletionRequest(withPart({ type: "file", file: { filename: "a.pdf", file_data: PDF } }))).toBeNull();
    expect(validateChatCompletionRequest(withPart({ type: "file", file: { file_data: "https://example.com/a.pdf" } }))).toBeNull();
    expect(validateChatCompletionRequest(withPart({ type: "file", file: { file_id: "file-1" } }))).toMatch(/file_id/);
    expect(validateChatCompletionRequest(withPart({ type: "file", file: { file_data: "data:application/zip;base64,UEsDBA==" } }))).toMatch(/PDF/);
    expect(validateChatCompletionRequest(withPart({ type: "file", file: { file_data: "http://127.0.0.1/a.pdf" } }))).toMatch(/public/);
    expect(validateChatCompletionRequest(withPart({ type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }))).toMatch(/Audio input is not supported/);
  });

  it("turns files into Claude documents", () => {
    const pdf: any = chatToAnthropic(withPart({ type: "file", file: { filename: "a.pdf", file_data: PDF } }));
    expect(pdf.messages[0].content[0]).toEqual({ type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQK" }, title: "a.pdf" });
    const text: any = chatToAnthropic(withPart({ type: "file", file: { file_data: `data:text/plain;base64,${Buffer.from("hi").toString("base64")}` } }));
    expect(text.messages[0].content[0]).toEqual({ type: "document", source: { type: "text", media_type: "text/plain", data: "hi" } });
    const url: any = chatToAnthropic(withPart({ type: "file", file: { file_data: "https://example.com/a.pdf" } }));
    expect(url.messages[0].content[0]).toEqual({ type: "document", source: { type: "url", url: "https://example.com/a.pdf" } });
  });

  it("turns files into Codex input_file parts", () => {
    const data: any = chatToResponses(withPart({ type: "file", file: { file_data: PDF } }, "openai/gpt-5"));
    expect(data.input[0].content[0]).toEqual({ type: "input_file", filename: "document.pdf", file_data: PDF });
    const url: any = chatToResponses(withPart({ type: "file", file: { file_data: "https://example.com/a.pdf" } }, "openai/gpt-5"));
    expect(url.input[0].content[0]).toEqual({ type: "input_file", file_url: "https://example.com/a.pdf" });
  });

  it("drops empty system messages instead of sending empty blocks", () => {
    const out: any = chatToAnthropic(req({ messages: [{ role: "system", content: "" }, ...hello] }));
    expect(out.system).toHaveLength(1);
  });

  it("passes cache_control through to Claude, including on system parts", () => {
    const out: any = chatToAnthropic(req({ messages: [
      { role: "system", content: [{ type: "text", text: "long rules", cache_control: { type: "ephemeral" } }] },
      { role: "user", content: [{ type: "text", text: "q", cache_control: { type: "ephemeral" } }] },
    ] }));
    expect(out.system[1]).toEqual({ type: "text", text: "long rules", cache_control: { type: "ephemeral" } });
    expect(out.messages[0].content).toEqual([{ type: "text", text: "q", cache_control: { type: "ephemeral" } }]);
  });
});

describe("Codex non-streamed answers", () => {
  it("rebuilds the output from output_item.done when response.completed carries none", async () => {
    const imageItem = { type: "image_generation_call", result: "QUJD", output_format: "png" };
    const forward = async () => sse([
      { type: "response.output_item.done", output_index: 1, item: { type: "message", content: [{ type: "output_text", text: "Here" }] } },
      { type: "response.output_item.done", output_index: 0, item: imageItem },
      { type: "response.completed", response: { id: "r", status: "completed", output: [], usage: {} } },
    ]);
    const res = await call(openAIOptions(forward), { model: "openai/gpt-6.2-sol", modalities: ["image", "text"], messages: hello });
    expect(res.json().choices[0].message).toMatchObject({ content: "Here", images: [{ image_url: { url: "data:image/png;base64,QUJD" } }] });
  });
});

describe("7. OpenRouter response details", () => {
  it("reports cached, cache-write and reasoning tokens, cost and provider", () => {
    const claude = anthropicToChat({ id: "m", content: [], stop_reason: "stop_sequence", usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 7, output_tokens_details: { thinking_tokens: 4 } } });
    expect(claude.usage).toEqual({
      prompt_tokens: 115, completion_tokens: 7, total_tokens: 122,
      prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 5 },
      completion_tokens_details: { reasoning_tokens: 4 }, cost: 0,
    });
    expect(claude).toMatchObject({ provider: "Anthropic", choices: [{ finish_reason: "stop", native_finish_reason: "stop_sequence" }] });

    const codex = responsesToChat({ id: "r", status: "completed", output: [], usage: { input_tokens: 50, output_tokens: 9, input_tokens_details: { cached_tokens: 40 }, output_tokens_details: { reasoning_tokens: 6 } } });
    expect(codex.usage).toMatchObject({ prompt_tokens: 50, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 6 } });
    expect(codex).toMatchObject({ provider: "OpenAI", choices: [{ native_finish_reason: "completed" }] });
  });

  it("keeps quota accounting on raw provider numbers", async () => {
    const onUsage = vi.fn();
    const forward = async () => new Response(JSON.stringify({ id: "m", content: [{ type: "text", text: "x" }], stop_reason: "end_turn", usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 2 } }), { headers: { "content-type": "application/json" } });
    await call(claudeOptions(forward, { onUsage }), { model: "anthropic/claude", messages: hello });
    expect(onUsage.mock.calls[0][1].usage).toEqual({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 100, cacheCreationTokens: 0 });
  });

  it("uses numeric error codes with the provider name", async () => {
    const forward = async () => new Response(JSON.stringify({ error: { message: "nope" } }), { status: 404 });
    const res = await call(claudeOptions(forward), { model: "anthropic/claude", messages: hello });
    expect(res.json()).toEqual({ error: { message: "nope", type: "upstream_error", param: null, code: 404, metadata: { provider_name: "Anthropic" } } });
  });

  it("ends a failed stream with an OpenRouter error chunk", async () => {
    const forward = async () => sse([{ type: "response.output_text.delta", delta: "par" }, { type: "response.failed", response: { error: { message: "boom" } } }]);
    const res = await call(openAIOptions(forward), { model: "openai/gpt-5", stream: true, messages: hello });
    const last = chunks(res.text).at(-1);
    expect(last).toMatchObject({ error: { code: 502, message: "boom" }, choices: [{ finish_reason: "error" }], provider: "OpenAI" });
  });

  it("streams provider and native_finish_reason, and the usage chunk on usage.include", async () => {
    const forward = async () => sse([{ type: "response.output_text.delta", delta: "hi" }, codexDone()]);
    const all = chunks((await call(openAIOptions(forward), { model: "openai/gpt-5", stream: true, usage: { include: true }, messages: hello })).text);
    expect(all.every(c => c.provider === "OpenAI")).toBe(true);
    expect(all.at(-2).choices[0]).toMatchObject({ finish_reason: "stop", native_finish_reason: "completed" });
    expect(all.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, cost: 0 } });
  });
});
