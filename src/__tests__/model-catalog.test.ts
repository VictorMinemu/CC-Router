import express from "express";
import { createServer } from "http";
import { describe, expect, it, vi } from "vitest";
import { normalizeModels } from "../providers/model-discovery.js";
import { ModelCatalog, type ModelCatalogOptions } from "../providers/model-catalog.js";
import { mountChatCompletionsRoute } from "../proxy/chat-completions-route.js";
import { mountImagesRoute } from "../proxy/images-route.js";
import { mountModelsRoute } from "../proxy/models-server.js";
import { mountResponsesRoutes } from "../proxy/responses-server.js";

const anthropicAccount: any = { id: "a", tokens: { accessToken: "ant" }, enabled: true };
const openAIAccount: any = { id: "o", accessToken: "oa", enabled: true };

const CLAUDE = [
  { id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5", created_at: "2026-09-28T00:00:00Z", line: "sonnet", max_input_tokens: 1_000_000, max_tokens: 128_000,
    capabilities: { image_input: { supported: true }, pdf_input: { supported: true }, effort: { supported: true, low: { supported: true }, high: { supported: true }, max: { supported: true } }, thinking: { types: { adaptive: { supported: true }, enabled: { supported: false } } } },
    lifecycle: "active" },
  { id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6", created_at: "2026-02-17T00:00:00Z", line: "sonnet" },
  { id: "claude-sonnet-9-9", display_name: "Retired", created_at: "2027-01-01T00:00:00Z", line: "sonnet", lifecycle: "deprecated" },
  { id: "claude-opus-5-5", created_at: "2026-09-21T16:24:00Z", line: "opus" },
];
const CODEX = [
  { slug: "gpt-6.2-astra", display_name: "GPT-6.2-Astra", context_window: 272_000, input_modalities: ["text", "image"], supported_reasoning_levels: [{ effort: "low" }, { effort: "xhigh" }, { effort: "ultra" }], priority: 2, visibility: "list" },
  { slug: "gpt-6.1-sol", display_name: "GPT-6.1-Sol", context_window: 500_000, input_modalities: ["text", "image"], priority: 5, visibility: "list" },
  { slug: "gpt-reserve", priority: 1, visibility: "hide" },
];

function catalog(extra: Partial<ModelCatalogOptions> = {}) {
  const fetchAnthropicModels = vi.fn(async () => normalizeModels({ data: CLAUDE }));
  const fetchOpenAIModels = vi.fn(async () => normalizeModels({ models: CODEX }));
  const instance = new ModelCatalog({
    getAnthropicAccounts: () => [anthropicAccount],
    getOpenAIAccounts: () => [openAIAccount],
    fetchAnthropicModels,
    fetchOpenAIModels,
    ...extra,
  });
  return { catalog: instance, fetchAnthropicModels, fetchOpenAIModels };
}

describe("provider metadata", () => {
  it("reads Claude capabilities", () => {
    const [model] = normalizeModels({ data: CLAUDE });
    expect(model).toEqual({
      id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", created: Date.parse("2026-09-28T00:00:00Z") / 1000, family: "sonnet",
      contextLength: 1_000_000, maxOutputTokens: 128_000, inputModalities: ["text", "image", "file"],
      reasoningEfforts: ["low", "high", "max"], thinking: { adaptive: true, budget: false },
    });
  });

  it("reads Codex metadata", () => {
    const [first, , hidden] = normalizeModels({ models: CODEX });
    expect(first).toEqual({
      id: "gpt-6.2-astra", name: "GPT-6.2-Astra", contextLength: 272_000, inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "xhigh", "ultra"], priority: 2,
    });
    expect(hidden).toMatchObject({ id: "gpt-reserve", hidden: true });
  });
});

describe("model resolution", () => {
  it("accepts listed models in every spelling", async () => {
    const { catalog: c } = catalog();
    for (const id of ["anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5.5", "claude-sonnet-5-5", "claude-sonnet-5.5"]) {
      expect(await c.resolve(id)).toMatchObject({ ok: true, provider: "anthropic_subscription", publicId: "anthropic/claude-sonnet-5-5", upstreamModel: "claude-sonnet-5-5", verified: true });
    }
    expect(await c.resolve("openai/gpt-6.2-astra")).toMatchObject({ ok: true, provider: "openai_subscription", upstreamModel: "gpt-6.2-astra" });
  });

  it("routes a bare OpenAI id to OpenAI", async () => {
    const { catalog: c } = catalog();
    expect(await c.resolve("gpt-6.1-sol")).toMatchObject({ ok: true, provider: "openai_subscription", publicId: "openai/gpt-6.1-sol" });
  });

  it("routes bare OpenAI ids and aliases to OpenAI when no Claude account is connected", async () => {
    const { catalog: c } = catalog({
      getAnthropicAccounts: () => [],
      getModelRouting: () => ({ openAIAliases: { codex: "gpt-6.1-sol" } }),
    });
    expect(await c.resolve("gpt-6.1-sol")).toMatchObject({ ok: true, provider: "openai_subscription", verified: true });
    expect(await c.resolve("codex")).toMatchObject({ ok: true, provider: "openai_subscription", upstreamModel: "gpt-6.1-sol" });
    // Not an OpenAI model either: still handed to Claude unchecked.
    expect(await c.resolve("claude-sonnet-5-5")).toMatchObject({ ok: true, provider: "anthropic_subscription", verified: false });
  });

  it("rejects unknown models with suggestions", async () => {
    const { catalog: c } = catalog();
    expect(await c.resolve("anthropic/claude-sonet-5-5")).toMatchObject({
      ok: false, status: 404, code: "model_not_found", suggestions: ["anthropic/claude-sonnet-5-5"],
    });
    expect(await c.resolve("openai/gpt-6.2-astro")).toMatchObject({ ok: false, suggestions: ["openai/gpt-6.2-astra"] });
    expect(await c.resolve("totally-made-up")).toMatchObject({ ok: false, code: "model_not_found" });
    expect(await c.resolve("anthropic/gpt-6.1-sol")).toMatchObject({ ok: false, code: "model_not_found" });
    expect(await c.resolve("  ")).toMatchObject({ ok: false, status: 400, code: "invalid_model" });
  });

  it("refuses defaults that are not configured", async () => {
    const { catalog: c } = catalog();
    expect(await c.resolve("openai/default")).toMatchObject({ ok: false, code: "default_model_not_configured" });
    expect(await c.resolve("claude/default")).toMatchObject({ ok: false, code: "default_model_not_configured" });
  });

  it("resolves configured defaults and aliases, and checks their targets", async () => {
    let routing: any = { openAIDefaultModel: "gpt-6.1-sol", anthropicDefaultModel: "claude-opus-5-5", openAIAliases: { codex: "gpt-6.2-astra" } };
    const { catalog: c } = catalog({ getModelRouting: () => routing });
    expect(await c.resolve("openai/default")).toMatchObject({ ok: true, upstreamModel: "gpt-6.1-sol" });
    expect(await c.resolve("claude/default")).toMatchObject({ ok: true, upstreamModel: "claude-opus-5-5" });
    expect(await c.resolve("openai/codex")).toMatchObject({ ok: true, publicId: "openai/gpt-6.2-astra" });
    routing = { openAIDefaultModel: "gpt-retired" };
    expect(await c.resolve("openai/default")).toMatchObject({ ok: false, code: "model_not_found" });
  });

  it("maps claude/<line> to the newest active model of that line", async () => {
    const { catalog: c } = catalog();
    expect(await c.resolve("claude/sonnet")).toMatchObject({ ok: true, upstreamModel: "claude-sonnet-5-5" });
    expect(await c.resolve("claude/opus")).toMatchObject({ ok: true, upstreamModel: "claude-opus-5-5" });
    expect(await c.resolve(undefined)).toMatchObject({ ok: true, upstreamModel: "claude-sonnet-5-5" });
    expect(await c.resolve("claude/haiku")).toMatchObject({ ok: false, code: "model_not_found" });
  });

  it("knows the configured image models only", async () => {
    const { catalog: c } = catalog();
    expect(await c.resolve("openai/gpt-image-2.5-flare")).toMatchObject({ ok: true, upstreamModel: "gpt-image-2.5-flare" });
    expect(c.resolveImage(undefined)).toMatchObject({ ok: true, upstreamModel: "gpt-image-2.5-flare" });
    expect(c.resolveImage("gpt-image-0")).toMatchObject({ ok: false, code: "model_not_found", suggestions: ["openai/gpt-image-2.5-flare"] });
    const custom = catalog({ getModelRouting: () => ({ imageModels: ["gpt-image-3"] }) }).catalog;
    expect(custom.resolveImage("openai/gpt-image-3")).toMatchObject({ ok: true, upstreamModel: "gpt-image-3" });
  });
});

describe("catalog freshness", () => {
  it("fetches once per TTL", async () => {
    const { catalog: c, fetchAnthropicModels } = catalog();
    await Promise.all([c.resolve("claude-sonnet-5-5"), c.resolve("claude-opus-5-5"), c.list()]);
    expect(fetchAnthropicModels).toHaveBeenCalledTimes(1);
  });

  it("picks up a model released after the last fetch", async () => {
    let now = 0;
    let models = [{ id: "claude-sonnet-5-5" }];
    const { catalog: c } = catalog({ now: () => now, fetchAnthropicModels: async () => models });
    expect((await c.resolve("claude-sonnet-6")).ok).toBe(false);
    models = [...models, { id: "claude-sonnet-6" }];
    now = 61_000;
    expect(await c.resolve("claude-sonnet-6")).toMatchObject({ ok: true, upstreamModel: "claude-sonnet-6" });
  });

  it("drops a retired model when the catalog is refetched", async () => {
    let now = 0;
    let models = [{ id: "claude-sonnet-5-5" }, { id: "claude-old" }];
    const { catalog: c } = catalog({ now: () => now, fetchAnthropicModels: async () => models });
    expect((await c.resolve("claude-old")).ok).toBe(true);
    models = [{ id: "claude-sonnet-5-5" }];
    now = 11 * 60_000;
    expect((await c.resolve("claude-old")).ok).toBe(false);
  });

  it("keeps the last good catalog when the provider fails", async () => {
    let now = 0;
    let fail = false;
    const { catalog: c } = catalog({ now: () => now, fetchAnthropicModels: async () => { if (fail) throw new Error("down"); return [{ id: "claude-sonnet-5-5" }]; } });
    expect((await c.resolve("claude-sonnet-5-5")).ok).toBe(true);
    fail = true;
    now = 11 * 60_000;
    expect(await c.resolve("claude-sonnet-5-5")).toMatchObject({ ok: true, verified: true });
    expect((await c.resolve("claude-nope")).ok).toBe(false);
  });

  it("lets ids through unchecked while a provider catalog has never been reachable", async () => {
    const { catalog: c } = catalog({ fetchOpenAIModels: async () => { throw new Error("down"); } });
    expect(await c.resolve("openai/gpt-anything")).toMatchObject({ ok: true, verified: false, upstreamModel: "gpt-anything" });
  });

  it("chooses an image driver the subscription actually has", async () => {
    expect(await catalog().catalog.imageDriverModel()).toBe("gpt-6.2-astra");
    expect(await catalog({ getModelRouting: () => ({ openAIDefaultModel: "gpt-6.1-sol" }) }).catalog.imageDriverModel()).toBe("gpt-6.1-sol");
  });
});

async function serve(mount: (app: express.Express) => void, path: string, body?: unknown, method = "POST") {
  const app = express();
  mount(app);
  const server = createServer(app);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json() as any };
  } finally {
    await new Promise<void>(r => server.close(() => r()));
  }
}

const hello = [{ role: "user", content: "hi" }];

describe("gateway routes reject unknown models before calling a provider", () => {
  it("chat completions", async () => {
    const forwardAnthropic = vi.fn();
    const forwardOpenAI = vi.fn();
    const { catalog: c } = catalog();
    const res = await serve(app => mountChatCompletionsRoute(app, {
      getAnthropicAccount: () => anthropicAccount, getOpenAIAccount: () => openAIAccount, forwardAnthropic, forwardOpenAI, catalog: c,
    }), "/v1/chat/completions", { model: "anthropic/claude-sonet-5-5", messages: hello });
    expect(res.status).toBe(404);
    expect(res.json.error).toMatchObject({ code: 404, type: "invalid_request_error", metadata: { reason: "model_not_found", suggestions: ["anthropic/claude-sonnet-5-5"] } });
    expect(forwardAnthropic).not.toHaveBeenCalled();
    expect(forwardOpenAI).not.toHaveBeenCalled();
  });

  it("chat completions routes a bare OpenAI id and answers with the canonical id", async () => {
    const forwardOpenAI = vi.fn(async () => new Response(
      `data: ${JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    ));
    const { catalog: c } = catalog();
    const res = await serve(app => mountChatCompletionsRoute(app, {
      getAnthropicAccount: () => anthropicAccount, getOpenAIAccount: () => openAIAccount, forwardOpenAI, catalog: c,
    }), "/v1/chat/completions", { model: "gpt-6.1-sol", messages: hello });
    expect(res.status).toBe(200);
    expect(res.json.model).toBe("openai/gpt-6.1-sol");
    expect((forwardOpenAI.mock.calls[0] as any)[0].body.model).toBe("gpt-6.1-sol");
  });

  it("image generations", async () => {
    const forwardOpenAI = vi.fn();
    const { catalog: c } = catalog();
    const res = await serve(app => mountImagesRoute(app, { getOpenAIAccount: () => openAIAccount, forwardOpenAI, catalog: c }),
      "/v1/images/generations", { model: "gpt-image-0", prompt: "a cat" });
    expect(res.status).toBe(404);
    expect(res.json.error).toMatchObject({ code: "model_not_found" });
    expect(forwardOpenAI).not.toHaveBeenCalled();
  });

  it("responses", async () => {
    const forwardOpenAI = vi.fn();
    const { catalog: c } = catalog();
    const res = await serve(app => mountResponsesRoutes(app, { getOpenAIAccount: () => openAIAccount, forwardOpenAI, catalog: c } as any),
      "/v1/responses", { model: "openai/gpt-nope", input: [] });
    expect(res.status).toBe(404);
    expect(res.json.error).toMatchObject({ code: "model_not_found" });
    expect(forwardOpenAI).not.toHaveBeenCalled();
  });
});

describe("/v1/models", () => {
  const mount = (app: express.Express) => mountModelsRoute(app, {
    getAnthropicAccounts: () => [anthropicAccount],
    getOpenAIAccounts: () => [openAIAccount],
    fetchAnthropicModels: async () => normalizeModels({ data: CLAUDE }),
    fetchOpenAIModels: async () => normalizeModels({ models: CODEX }),
  });

  it("describes each model like OpenRouter", async () => {
    const { json } = await serve(mount, "/v1/models", undefined, "GET");
    const sonnet = json.data.find((m: any) => m.id === "anthropic/claude-sonnet-5-5");
    expect(sonnet).toMatchObject({
      object: "model", name: "Claude Sonnet 5.5", created: Date.parse("2026-09-28T00:00:00Z") / 1000, context_length: 1_000_000,
      architecture: { modality: "text+image+file->text", input_modalities: ["text", "image", "file"], output_modalities: ["text"], tokenizer: "Claude" },
      pricing: { prompt: "0", completion: "0" },
      top_provider: { context_length: 1_000_000, max_completion_tokens: 128_000 },
      supported_parameters: expect.arrayContaining(["tools", "reasoning", "stop"]),
      reasoning_efforts: ["low", "high", "max"],
    });
    const astra = json.data.find((m: any) => m.id === "openai/gpt-6.2-astra");
    expect(astra.architecture).toMatchObject({ input_modalities: ["text", "image"], output_modalities: ["text", "image"] });
    expect(astra.supported_parameters).not.toContain("temperature");
    expect(astra.reasoning_efforts).toEqual(["low", "xhigh"]);
    expect(json.data.find((m: any) => m.id === "openai/gpt-image-2.5-flare").architecture.output_modalities).toEqual(["image"]);
  });

  it("gives Codex CLI the real modalities, efforts and context window", async () => {
    const { json } = await serve(mount, "/v1/models", undefined, "GET");
    const astra = json.models.find((m: any) => m.slug === "openai/gpt-6.2-astra");
    expect(astra).toMatchObject({ input_modalities: ["text", "image"], context_window: 272_000, display_name: "openai/gpt-6.2-astra" });
    expect(astra.supported_reasoning_levels.map((l: any) => l.effort)).toEqual(["low", "xhigh"]);
    expect(json.models.some((m: any) => m.slug.includes("gpt-image"))).toBe(false);
  });

  it("serves a single model", async () => {
    expect((await serve(mount, "/v1/models/openai/gpt-6.1-sol", undefined, "GET")).json).toMatchObject({ id: "openai/gpt-6.1-sol", context_length: 500_000 });
    expect((await serve(mount, "/v1/models/openai/nope", undefined, "GET")).status).toBe(404);
  });
});
