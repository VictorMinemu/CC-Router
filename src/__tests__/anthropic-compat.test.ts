import { describe, expect, it } from "vitest";
import { createServer } from "http";
import express from "express";
import {
  anthropicUsage,
  estimateAnthropicInputTokens,
  upstreamErrorMessage,
  validateAnthropicMessagesRequest,
} from "../protocol/anthropic-compat.js";
import { anthropicToOpenAIResponses } from "../protocol/anthropic-to-openai.js";
import { createOpenAIStreamToAnthropicNormalizer } from "../protocol/openai-stream-to-anthropic.js";
import { openAIResponseToAnthropicMessage } from "../protocol/openai-response-to-anthropic.js";
import { mountMessagesCrossProviderRoute } from "../proxy/messages-cross-route.js";
import { mountResponsesRoutes } from "../proxy/responses-server.js";
import { ModelCatalog } from "../providers/model-catalog.js";
import { normalizeModels } from "../providers/model-discovery.js";
import type { OpenAIResponsesRequest } from "../protocol/openai-responses-types.js";
import { codexSessionHeaders } from "../providers/openai/codex-transport.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("Messages API validation", () => {
  const ok = { model: "openai/gpt-6.2-sol", max_tokens: 10, messages: [{ role: "user", content: "hi" }] };

  it("accepts a valid request, including a mid-conversation system message", () => {
    expect(validateAnthropicMessagesRequest(ok)).toBeNull();
    expect(validateAnthropicMessagesRequest({ ...ok, messages: [...ok.messages, { role: "system", content: "be brief" }] })).toBeNull();
  });

  it("rejects what the Messages API rejects", () => {
    expect(validateAnthropicMessagesRequest({ ...ok, max_tokens: undefined })).toBe("max_tokens: Field required");
    expect(validateAnthropicMessagesRequest({ ...ok, max_tokens: 0 })).toMatch(/positive integer/);
    expect(validateAnthropicMessagesRequest({ ...ok, messages: [] })).toMatch(/at least one message/);
    expect(validateAnthropicMessagesRequest({ ...ok, messages: [{ role: "bot", content: "x" }] })).toMatch(/role/);
  });

  it("rejects Anthropic server tools instead of silently dropping them", () => {
    const error = validateAnthropicMessagesRequest({ ...ok, tools: [{ type: "web_search_20250305", name: "web_search" }] });
    expect(error).toMatch(/web_search_20250305.*not available for OpenAI models/);
  });
});

describe("usage and token estimates", () => {
  it("splits cached tokens out of input_tokens, as Anthropic does", () => {
    expect(anthropicUsage({ input_tokens: 100, output_tokens: 7, input_tokens_details: { cached_tokens: 60 } })).toEqual({
      input_tokens: 40, output_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 60,
    });
  });

  it("counts an image as a fixed size, not its base64 length", () => {
    const big = "A".repeat(400_000);
    const tokens = estimateAnthropicInputTokens({
      messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: big } }] }],
    });
    expect(tokens).toBeLessThan(2_000);
  });

  it("grows with the text sent", () => {
    const short = estimateAnthropicInputTokens({ messages: [{ role: "user", content: "hi" }] });
    const long = estimateAnthropicInputTokens({ system: "x".repeat(4_000), messages: [{ role: "user", content: "hi" }] });
    expect(long - short).toBe(1_000);
  });

  it("reads OpenAI and ChatGPT backend error bodies", () => {
    expect(upstreamErrorMessage(JSON.stringify({ error: { message: "bad input" } }))).toBe("bad input");
    expect(upstreamErrorMessage(JSON.stringify({ detail: "Unsupported model" }))).toBe("Unsupported model");
  });
});

describe("Anthropic request → OpenAI Responses", () => {
  it("maps tool_choice, effort and system messages", () => {
    const body = anthropicToOpenAIResponses({
      model: "openai/gpt-6.2-sol",
      max_tokens: 50,
      output_config: { effort: "high" },
      tools: [{ name: "read", input_schema: { type: "object" } }],
      tool_choice: { type: "any", disable_parallel_tool_use: true },
      messages: [{ role: "user", content: "hi" }, { role: "system", content: "be brief" }],
    });
    expect(body.tool_choice).toBe("required");
    expect(body.parallel_tool_calls).toBe(false);
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(body.input[1]).toEqual({ role: "system", content: [{ type: "input_text", text: "be brief" }] });
  });

  it("maps disabled thinking to no reasoning", () => {
    const body = anthropicToOpenAIResponses({ model: "openai/x", max_tokens: 5, thinking: { type: "disabled" }, messages: [{ role: "user", content: "hi" }] });
    expect(body.reasoning).toEqual({ effort: "none" });
  });

  it("keeps images a tool returned and drops Claude thinking blocks", () => {
    const body = anthropicToOpenAIResponses({
      model: "openai/x",
      max_tokens: 5,
      messages: [
        { role: "user", content: "take a screenshot" },
        { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "tool_use", id: "call_1", name: "shot", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: [
          { type: "text", text: "here it is" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
        ] }] },
      ],
    });
    expect(body.input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "take a screenshot" }] },
      { type: "function_call", call_id: "call_1", name: "shot", arguments: "{}" },
      { type: "function_call_output", call_id: "call_1", output: "here it is" },
      { role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${PNG}` }] },
    ]);
  });

  it("sends PDFs as files and text documents as text", () => {
    const body = anthropicToOpenAIResponses({
      model: "openai/x",
      max_tokens: 5,
      messages: [{ role: "user", content: [
        { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } },
        { type: "document", source: { type: "text", media_type: "text/plain", data: "plain notes" } },
      ] }],
    });
    expect(body.input[0]).toEqual({ role: "user", content: [
      { type: "input_file", filename: "document.pdf", file_data: "data:application/pdf;base64,JVBERi0=" },
      { type: "input_text", text: "plain notes" },
    ] });
  });
});

describe("responses cut short by the token limit", () => {
  it("streams stop_reason max_tokens and the real usage", () => {
    const normalizer = createOpenAIStreamToAnthropicNormalizer({ estimatedInputTokens: 42 });
    const start = normalizer.convert({ type: "response.created", response: { id: "r", model: "m" } });
    expect((start[0] as any).message.usage.input_tokens).toBe(42);
    normalizer.convert({ type: "response.output_text.delta", delta: "partial" });
    const end = normalizer.convert({
      type: "response.incomplete",
      response: { incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 50, output_tokens: 5 } },
    });
    expect(end).toEqual([
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null },
        usage: { input_tokens: 50, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
      { type: "message_stop" },
    ]);
  });

  it("returns stop_reason max_tokens and drops a half-written tool call", () => {
    const message = openAIResponseToAnthropicMessage({
      id: "r",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [
        { type: "message", content: [{ type: "output_text", text: "Let me" }] },
        { type: "function_call", call_id: "c", name: "read", arguments: "{\"pa" },
      ],
    });
    expect(message.stop_reason).toBe("max_tokens");
    expect(message.content).toEqual([{ type: "text", text: "Let me" }]);
  });
});

const account = { id: "o", provider: "openai_subscription" as const, accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000, enabled: true };

function catalogWithOpenAIOnly(): ModelCatalog {
  return new ModelCatalog({
    getAnthropicAccounts: () => [],
    getOpenAIAccounts: () => [account],
    fetchOpenAIModels: async () => normalizeModels({ models: [{ slug: "gpt-6.2-sol", visibility: "list" }] }),
    getModelRouting: () => ({ openAIAliases: { codex: "gpt-6.2-sol" } }),
  });
}

function completedStream(text: string): Response {
  const events = [
    { type: "response.created", response: { id: "resp_1", model: "gpt-6.2-sol" } },
    { type: "response.output_text.delta", output_index: 0, delta: text },
    { type: "response.completed", response: { id: "resp_1", model: "gpt-6.2-sol", usage: { input_tokens: 9, output_tokens: 2 } } },
  ];
  return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

async function withServer(app: express.Express, run: (base: string) => Promise<void>): Promise<void> {
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("/v1/messages served by OpenAI", () => {
  function app(forward: (body: OpenAIResponsesRequest) => Response) {
    const instance = express();
    mountMessagesCrossProviderRoute(instance, {
      getOpenAIAccount: () => account,
      catalog: catalogWithOpenAIOnly(),
      forwardOpenAI: async ({ body }) => forward(body),
    });
    instance.use((_req, res) => { res.status(418).json({ proxied: true }); });
    return instance;
  }

  it("routes bare OpenAI ids and aliases without the openai/ prefix", async () => {
    const seen: string[] = [];
    await withServer(app(body => { seen.push(body.model); return completedStream("hi"); }), async base => {
      for (const model of ["gpt-6.2-sol", "codex"]) {
        const res = await post(`${base}/v1/messages`, { model, max_tokens: 10, messages: [{ role: "user", content: "hi" }] });
        expect(res.status).toBe(200);
      }
      // A Claude id still goes to the Claude path.
      const claude = await post(`${base}/v1/messages`, { model: "claude-sonnet-5-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] });
      expect(claude.status).toBe(418);
    });
    expect(seen).toEqual(["gpt-6.2-sol", "gpt-6.2-sol"]);
  });

  it("answers 404 for a bare id no provider knows, instead of sending it to the Claude path", async () => {
    await withServer(app(() => completedStream("")), async base => {
      const res = await post(`${base}/v1/messages`, { model: "gpt-no-such-model", max_tokens: 10, messages: [{ role: "user", content: "hi" }] });
      expect(res.status).toBe(404);
      expect((await res.json() as { error: { type: string } }).error.type).toBe("not_found_error");
    });
  });

  it("estimates count_tokens for OpenAI models and passes Claude ones through", async () => {
    await withServer(app(() => completedStream("")), async base => {
      const res = await post(`${base}/v1/messages/count_tokens`, { model: "openai/gpt-6.2-sol", messages: [{ role: "user", content: "x".repeat(400) }] });
      expect(res.status).toBe(200);
      expect((await res.json() as { input_tokens: number }).input_tokens).toBeGreaterThanOrEqual(100);
      const claude = await post(`${base}/v1/messages/count_tokens`, { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "x" }] });
      expect(claude.status).toBe(418);
    });
  });

  it("answers a malformed request with 400 invalid_request_error before calling OpenAI", async () => {
    let called = false;
    await withServer(app(() => { called = true; return completedStream(""); }), async base => {
      const res = await post(`${base}/v1/messages`, { model: "openai/gpt-6.2-sol", messages: [] });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ type: "error", error: { type: "invalid_request_error", message: "max_tokens: Field required" } });
    });
    expect(called).toBe(false);
  });

  it("maps an OpenAI error to the Anthropic error shape, streaming or not", async () => {
    const rejected = () => new Response(JSON.stringify({ detail: "Unsupported parameter: foo" }), { status: 400, headers: { "content-type": "text/event-stream" } });
    await withServer(app(rejected), async base => {
      for (const stream of [false, true]) {
        const res = await post(`${base}/v1/messages`, { model: "openai/gpt-6.2-sol", max_tokens: 10, stream, messages: [{ role: "user", content: "hi" }] });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ type: "error", error: { type: "invalid_request_error", message: "OpenAI returned HTTP 400: Unsupported parameter: foo" } });
      }
    });
  });
});

describe("/v1/responses (Codex clients)", () => {
  function app(forward: (body: OpenAIResponsesRequest) => Response) {
    const instance = express();
    mountResponsesRoutes(instance, {
      getOpenAIAccount: () => account,
      catalog: catalogWithOpenAIOnly(),
      forwardOpenAI: async ({ body }) => forward(body),
    });
    return instance;
  }

  it("accepts input as a plain string and a bare model id", async () => {
    const seen: OpenAIResponsesRequest[] = [];
    await withServer(app(body => { seen.push(body); return completedStream("ok"); }), async base => {
      const res = await post(`${base}/v1/responses`, { model: "gpt-6.2-sol", input: "hello", stream: true });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("response.completed");
    });
    expect(seen[0].input).toEqual([{ role: "user", content: [{ type: "input_text", text: "hello" }] }]);
    expect(seen[0].model).toBe("gpt-6.2-sol");
  });

  it("returns the Response object when the client did not ask for a stream", async () => {
    const stream = () => {
      const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Roma", annotations: [] }] };
      const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "f", arguments: "{}", status: "completed" };
      const events = [
        { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
        { type: "response.output_item.done", output_index: 1, item: call },
        { type: "response.output_item.done", output_index: 0, item: message },
        { type: "response.completed", response: { id: "resp_1", model: "gpt-6.2-sol", status: "completed", output: [], usage: { input_tokens: 5, output_tokens: 1 } } },
      ];
      return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    };
    await withServer(app(stream), async base => {
      for (const body of [{ model: "gpt-6.2-sol", input: "x" }, { model: "gpt-6.2-sol", input: "x", stream: false }]) {
        const res = await post(`${base}/v1/responses`, body);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("application/json");
        const json = await res.json() as { object: string; status: string; output: Array<{ type: string }>; usage: unknown };
        expect(json.object).toBe("response");
        expect(json.status).toBe("completed");
        expect(json.output.map(item => item.type)).toEqual(["message", "function_call"]);
        expect(json.usage).toEqual({ input_tokens: 5, output_tokens: 1 });
      }
    });
  });

  it("turns a failed or truncated stream into an OpenAI error when not streaming", async () => {
    const failed = () => new Response(`data: ${JSON.stringify({ type: "response.failed", response: { error: { code: "server_error", message: "boom" } } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    const truncated = () => new Response(`data: ${JSON.stringify({ type: "response.created", response: {} })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    const tooLong = () => new Response(`data: ${JSON.stringify({ type: "response.failed", response: { error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model." } } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    for (const [forward, status, code] of [[failed, 502, "server_error"], [truncated, 502, null], [tooLong, 400, "context_length_exceeded"]] as const) {
      await withServer(app(forward), async base => {
        const res = await post(`${base}/v1/responses`, { model: "gpt-6.2-sol", input: "x" });
        expect(res.status).toBe(status);
        expect((await res.json() as { error: { code: string | null } }).error.code).toBe(code);
      });
    }
  });

  it("answers errors with the OpenAI error object", async () => {
    const rejected = () => new Response(JSON.stringify({ detail: "Bad tool" }), { status: 400, headers: { "content-type": "text/event-stream" } });
    await withServer(app(rejected), async base => {
      const bad = await post(`${base}/v1/responses`, { model: "gpt-6.2-sol" });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ error: { message: "Missing required parameter: 'input'.", type: "invalid_request_error", param: null, code: null } });

      const upstream = await post(`${base}/v1/responses`, { model: "gpt-6.2-sol", input: "x" });
      expect(upstream.status).toBe(400);
      expect(await upstream.json()).toEqual({ error: { message: "OpenAI returned HTTP 400: Bad tool", type: "invalid_request_error", param: null, code: null } });

      const unknown = await post(`${base}/v1/responses`, { model: "gpt-nope", input: "x" });
      expect(unknown.status).toBe(404);
      expect((await unknown.json() as { error: { type: string } }).error.type).toBe("not_found_error");
    });
  });
});

describe("context window exceeded", () => {
  function app(forward: () => Response) {
    const instance = express();
    mountMessagesCrossProviderRoute(instance, {
      getOpenAIAccount: () => account,
      catalog: catalogWithOpenAIOnly(),
      forwardOpenAI: async () => forward(),
    });
    return instance;
  }
  const request = (stream: boolean) => ({ model: "openai/gpt-6.2-sol", max_tokens: 10, stream, messages: [{ role: "user", content: "hi" }] });

  it("answers with Anthropic's prompt-too-long wording so Claude Code compacts", async () => {
    const rejected = () => new Response(JSON.stringify({ error: { message: "Your input exceeds the context window of this model.", code: "context_length_exceeded" } }), { status: 400 });
    await withServer(app(rejected), async base => {
      const res = await post(`${base}/v1/messages`, request(false));
      expect(res.status).toBe(400);
      const body = await res.json() as { error: { type: string; message: string } };
      expect(body.error.type).toBe("invalid_request_error");
      expect(body.error.message).toMatch(/^prompt is too long: .*capability_rejected: prompt_too_long/);
    });
  });

  it("does the same when the failure arrives mid-stream", async () => {
    const failed = () => new Response([
      { type: "response.created", response: { id: "r", model: "m" } },
      { type: "response.failed", response: { error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model." } } },
    ].map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    await withServer(app(failed), async base => {
      const text = await (await post(`${base}/v1/messages`, request(true))).text();
      expect(text).toContain("event: error");
      expect(text).toContain("prompt is too long");
      expect(text).not.toContain("Invalid or incomplete");
    });
  });
});

describe("session id for the backend prompt cache", () => {
  it("takes Codex's or Claude Code's session id, then the fallbacks, and ignores junk", () => {
    expect(codexSessionHeaders({ "session-id": "abc-1" }, "key")).toEqual({ "session-id": "abc-1" });
    expect(codexSessionHeaders({ "x-claude-code-session-id": "cc-2" }, "key")).toEqual({ "session-id": "cc-2" });
    expect(codexSessionHeaders({ "session-id": "bad value\n" }, undefined, "key-3")).toEqual({ "session-id": "key-3" });
    expect(codexSessionHeaders({})).toEqual({});
  });

  it("is sent to the backend by /v1/messages and /v1/responses", async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    const messages = express();
    mountMessagesCrossProviderRoute(messages, {
      getOpenAIAccount: () => account,
      catalog: catalogWithOpenAIOnly(),
      forwardOpenAI: async ({ headers }) => { seen.push(headers); return completedStream("ok"); },
    });
    mountResponsesRoutes(messages, {
      getOpenAIAccount: () => account,
      catalog: catalogWithOpenAIOnly(),
      forwardOpenAI: async ({ headers }) => { seen.push(headers); return completedStream("ok"); },
    });
    await withServer(messages, async base => {
      await fetch(`${base}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-claude-code-session-id": "claude-session" }, body: JSON.stringify({ model: "gpt-6.2-sol", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }) });
      await fetch(`${base}/v1/responses`, { method: "POST", headers: { "content-type": "application/json", "session-id": "codex-session" }, body: JSON.stringify({ model: "gpt-6.2-sol", input: "hi", stream: true }) });
      await post(`${base}/v1/responses`, { model: "gpt-6.2-sol", input: "hi", stream: true, prompt_cache_key: "sdk-key" });
      await post(`${base}/v1/responses`, { model: "gpt-6.2-sol", input: "hi", stream: true });
    });
    expect(seen.map(h => h?.["session-id"])).toEqual(["claude-session", "codex-session", "sdk-key", expect.stringMatching(/^[0-9a-f]{36}$/)]);
  });
});
