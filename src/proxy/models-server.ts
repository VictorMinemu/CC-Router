import express, { type Express, type Request, type Response } from "express";
import type { DiscoveredModel } from "../providers/model-discovery.js";
import { ModelCatalog, type CatalogModel } from "../providers/model-catalog.js";
import type { OpenAISubscriptionAccount } from "../providers/openai/token-refresher.js";
import type { ModelRoutingConfig } from "../protocol/model-ref.js";
import { buildModelRoutingUpdate } from "../protocol/model-routing-config.js";
import { REASONING_EFFORTS } from "../protocol/reasoning.js";
import type { Account } from "./types.js";

interface OpenAIModelList {
  object: "list";
  data: PublicModel[];
  models: CodexCliModel[];
}

/** OpenAI's model object plus the fields OpenRouter's /models adds. */
interface PublicModel {
  id: string;
  object: "model";
  created: number;
  owned_by: "anthropic_subscription" | "openai_subscription";
  name: string;
  description: string;
  context_length: number | null;
  architecture: {
    modality: string;
    input_modalities: string[];
    output_modalities: string[];
    tokenizer: string;
    instruct_type: null;
  };
  pricing: Record<"prompt" | "completion" | "request" | "image" | "web_search" | "internal_reasoning", "0">;
  top_provider: { context_length: number | null; max_completion_tokens: number | null; is_moderated: false };
  per_request_limits: null;
  supported_parameters: string[];
  /** Reasoning efforts the model accepts (CC-Router extension). */
  reasoning_efforts?: string[];
}

interface CodexCliModel {
  slug: string;
  display_name: string;
  description: string;
  supported_reasoning_levels: Array<{ effort: string; description: string }>;
  input_modalities: string[];
  supported_in_api: boolean;
  [key: string]: unknown;
}

export interface ModelsRouteOptions {
  getAnthropicAccounts: () => Account[];
  getOpenAIAccounts: () => OpenAISubscriptionAccount[];
  getModelRouting?: () => ModelRoutingConfig;
  setModelRouting?: (next: ModelRoutingConfig) => Promise<void>;
  prepareOpenAIAccount?: (account: OpenAISubscriptionAccount) => Promise<boolean>;
  fetchAnthropicModels?: (account: Account) => Promise<Array<string | DiscoveredModel>>;
  fetchOpenAIModels?: (account: OpenAISubscriptionAccount) => Promise<Array<string | DiscoveredModel>>;
  modelRouting?: ModelRoutingConfig;
  /** Shared with the request routes so listing and validation agree. */
  catalog?: ModelCatalog;
}

export function mountModelsRoute(app: Express, opts: ModelsRouteOptions): void {
  const catalog = opts.catalog ?? new ModelCatalog({
    getAnthropicAccounts: opts.getAnthropicAccounts,
    getOpenAIAccounts: opts.getOpenAIAccounts,
    prepareOpenAIAccount: opts.prepareOpenAIAccount,
    fetchAnthropicModels: opts.fetchAnthropicModels,
    fetchOpenAIModels: opts.fetchOpenAIModels,
    getModelRouting: () => currentModelRouting(opts),
  });

  app.get("/v1/models", async (_req: Request, res: Response) => {
    const models = await listModels(catalog, currentModelRouting(opts));
    const body: OpenAIModelList = {
      object: "list",
      data: models.map(publicModel),
      models: models.filter(model => model.kind === "chat").map(toCodexCliModel),
    };
    res.json(body);
  });

  app.get("/v1/models/:provider/:model", async (req: Request, res: Response) => {
    const id = `${req.params.provider}/${req.params.model}`;
    const model = (await listModels(catalog, currentModelRouting(opts))).find(entry => entry.publicId === id);
    if (!model) {
      res.status(404).json({ error: { message: `The model "${id}" is not available`, type: "invalid_request_error", param: null, code: 404 } });
      return;
    }
    res.json(publicModel(model));
  });

  app.get("/cc-router/models", async (_req: Request, res: Response) => {
    res.json({
      routing: currentModelRouting(opts),
      models: (await listModels(catalog, currentModelRouting(opts))).map(publicModel),
    });
  });

  app.patch("/cc-router/models", express.json({ limit: "16kb" }), async (req: Request, res: Response) => {
    if (!opts.setModelRouting) {
      res.status(501).json({ error: "Model routing updates are not available" });
      return;
    }

    const body = (req.body ?? {}) as { claudeModel?: unknown; openAIModel?: unknown };
    if (body.claudeModel !== undefined && typeof body.claudeModel !== "string") {
      res.status(400).json({ error: "claudeModel must be a string" });
      return;
    }
    if (body.openAIModel !== undefined && typeof body.openAIModel !== "string") {
      res.status(400).json({ error: "openAIModel must be a string" });
      return;
    }

    const next = buildModelRoutingUpdate(currentModelRouting(opts), {
      claudeModel: body.claudeModel,
      openAIModel: body.openAIModel,
    });
    await opts.setModelRouting(next);
    res.json({ routing: next });
  });
}

function currentModelRouting(opts: ModelsRouteOptions): ModelRoutingConfig {
  return opts.getModelRouting?.() ?? opts.modelRouting ?? {};
}

/** Provider models plus the configured aliases that point at one of them. */
async function listModels(catalog: ModelCatalog, config: ModelRoutingConfig): Promise<CatalogModel[]> {
  const models = new Map((await catalog.list()).map(model => [model.publicId, model]));
  const alias = (aliasId: string, targetId: string) => {
    const target = models.get(targetId);
    if (target && !models.has(aliasId)) models.set(aliasId, { ...target, publicId: aliasId, name: `${aliasId} → ${target.name ?? target.id}` });
  };

  for (const [name, upstream] of Object.entries(config.openAIAliases ?? {})) alias(`openai/${name}`, `openai/${upstream}`);
  for (const [name, upstream] of Object.entries(config.anthropicAliases ?? {})) alias(name, `anthropic/${upstream}`);
  if (config.anthropicDefaultModel) alias("claude/default", `anthropic/${config.anthropicDefaultModel}`);
  if (config.openAIDefaultModel) alias("openai/default", `openai/${config.openAIDefaultModel}`);

  return [...models.values()].sort((a, b) => a.publicId.localeCompare(b.publicId));
}

const FREE = { prompt: "0", completion: "0", request: "0", image: "0", web_search: "0", internal_reasoning: "0" } as const;
const ANTHROPIC_PARAMETERS = ["max_tokens", "temperature", "top_p", "stop", "tools", "tool_choice", "reasoning", "include_reasoning", "response_format", "structured_outputs"];
const OPENAI_PARAMETERS = ["max_tokens", "stop", "tools", "tool_choice", "reasoning", "include_reasoning", "response_format", "structured_outputs", "modalities"];

function publicModel(model: CatalogModel): PublicModel {
  const image = model.kind === "image";
  const input = image ? ["text"] : model.inputModalities ?? ["text"];
  const output = image ? ["image"] : model.provider === "openai_subscription" ? ["text", "image"] : ["text"];
  // Only efforts the gateway accepts (Codex advertises "ultra" but rejects it).
  const efforts = (model.reasoningEfforts ?? []).filter(effort => effort !== "none" && REASONING_EFFORTS.has(effort));
  return {
    id: model.publicId,
    object: "model",
    created: model.created ?? 0,
    owned_by: model.provider,
    name: model.name ?? model.id,
    description: model.description ?? (image ? "Image generation through the ChatGPT subscription" : ""),
    context_length: model.contextLength ?? null,
    architecture: {
      modality: `${input.join("+")}->${output.join("+")}`,
      input_modalities: input,
      output_modalities: output,
      tokenizer: model.provider === "anthropic_subscription" ? "Claude" : "GPT",
      instruct_type: null,
    },
    pricing: FREE,
    top_provider: { context_length: model.contextLength ?? null, max_completion_tokens: model.maxOutputTokens ?? null, is_moderated: false },
    per_request_limits: null,
    supported_parameters: image ? [] : model.provider === "anthropic_subscription" ? ANTHROPIC_PARAMETERS : OPENAI_PARAMETERS,
    ...(efforts.length ? { reasoning_efforts: efforts } : {}),
  };
}

const EFFORT_DESCRIPTIONS: Record<string, string> = {
  minimal: "Minimal reasoning",
  low: "Fast responses with lighter reasoning",
  medium: "Balanced reasoning for everyday tasks",
  high: "Deeper reasoning for complex tasks",
  xhigh: "Extra deep reasoning",
  max: "Maximum reasoning",
};

function toCodexCliModel(model: CatalogModel): CodexCliModel {
  // Codex CLI only knows text and image inputs.
  const input = (model.inputModalities ?? ["text"]).filter(m => m === "text" || m === "image");
  const efforts = (model.reasoningEfforts ?? []).filter(effort => effort in EFFORT_DESCRIPTIONS);
  const levels = (efforts.length ? efforts : ["low", "medium", "high"]).map(effort => ({ effort, description: EFFORT_DESCRIPTIONS[effort] }));
  const context = model.contextLength ?? 128_000;
  return {
    prefer_websockets: true,
    support_verbosity: true,
    default_verbosity: "medium",
    apply_patch_tool_type: "freeform",
    web_search_tool_type: "text_and_image",
    input_modalities: input,
    supports_image_detail_original: false,
    truncation_policy: { mode: "tokens", limit: 10_000 },
    supports_parallel_tool_calls: true,
    tool_mode: null,
    multi_agent_version: null,
    use_responses_lite: false,
    auto_review_model_override: null,
    context_window: context,
    max_context_window: context,
    auto_compact_token_limit: null,
    reasoning_summary_format: "experimental",
    default_reasoning_summary: "none",
    slug: model.publicId,
    display_name: model.publicId,
    description: model.description ?? `${model.provider} model routed by CC-Router`,
    default_reasoning_level: levels.some(level => level.effort === "medium") ? "medium" : levels[0].effort,
    supported_reasoning_levels: levels,
    shell_type: "shell_command",
    visibility: "list",
    minimal_client_version: "0.98.0",
    supported_in_api: true,
    availability_nux: null,
    upgrade: null,
    priority: model.provider === "openai_subscription" ? 20 : 10,
    base_instructions: "",
    model_messages: {},
    experimental_supported_tools: [],
    available_in_plans: [],
    supports_search_tool: false,
    default_service_tier: null,
    service_tiers: [],
    additional_speed_tiers: [],
    supports_reasoning_summaries: true,
  };
}
