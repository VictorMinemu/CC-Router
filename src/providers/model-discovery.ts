import type { OpenAISubscriptionAccount } from "./openai/token-refresher.js";
import type { Account } from "../proxy/types.js";

export const ANTHROPIC_MODELS_ENDPOINT = "https://api.anthropic.com/v1/models?limit=1000";
export const OPENAI_CODEX_MODELS_ENDPOINT = "https://chatgpt.com/backend-api/codex/models?client_version=1.0.0";
export const MODEL_DISCOVERY_TIMEOUT_MS = 3_000;

export type FetchLike = typeof fetch;

/** One model as the provider describes it. Only `id` is guaranteed. */
export interface DiscoveredModel {
  id: string;
  name?: string;
  description?: string;
  /** Unix seconds. */
  created?: number;
  /** Model line (sonnet, opus, …) when the provider reports one. */
  family?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  inputModalities?: string[];
  reasoningEfforts?: string[];
  /** Claude thinking modes the model accepts. */
  thinking?: { adaptive: boolean; budget: boolean };
  deprecated?: boolean;
  /** Lower is preferred (Codex ordering). */
  priority?: number;
  hidden?: boolean;
}

/** Models with whatever metadata the payload carries (Anthropic or Codex shape). */
export function normalizeModels(payload: unknown): DiscoveredModel[] {
  const models = new Map<string, DiscoveredModel>();
  for (const value of getModelValues(payload)) {
    const model = toDiscoveredModel(value);
    if (model && !models.has(model.id)) models.set(model.id, model);
  }
  return [...models.values()];
}

/** Accepts bare ids too, so callers and tests can pass either form. */
export function toDiscoveredModel(value: unknown): DiscoveredModel | undefined {
  const id = getModelId(value);
  if (!id) return undefined;
  if (typeof value !== "object" || value === null) return { id };
  const record = value as Record<string, any>;
  if (typeof record.slug === "string" && record.id === undefined) return codexModel(id, record);
  return anthropicModel(id, record);
}

function anthropicModel(id: string, record: Record<string, any>): DiscoveredModel {
  const capabilities = record.capabilities ?? {};
  const modalities = ["text"];
  if (capabilities.image_input?.supported) modalities.push("image");
  if (capabilities.pdf_input?.supported) modalities.push("file");
  const efforts = Object.entries(capabilities.effort ?? {})
    .filter(([key, value]) => key !== "supported" && (value as any)?.supported === true)
    .map(([key]) => key);
  const types = capabilities.thinking?.types;
  const created = typeof record.created_at === "string" ? Math.floor(Date.parse(record.created_at) / 1000) : undefined;
  return compact({
    id,
    name: stringOr(record.display_name),
    created: Number.isFinite(created) ? created : undefined,
    family: stringOr(record.line),
    contextLength: numberOr(record.max_input_tokens),
    maxOutputTokens: numberOr(record.max_tokens),
    inputModalities: record.capabilities ? modalities : undefined,
    reasoningEfforts: record.capabilities ? efforts : undefined,
    thinking: types ? { adaptive: types.adaptive?.supported === true, budget: types.enabled?.supported === true } : undefined,
    deprecated: record.lifecycle === "deprecated" || Boolean(record.deprecated_at) || undefined,
  });
}

function codexModel(id: string, record: Record<string, any>): DiscoveredModel {
  const efforts = Array.isArray(record.supported_reasoning_levels)
    ? record.supported_reasoning_levels.map((level: any) => level?.effort).filter((e: unknown): e is string => typeof e === "string")
    : undefined;
  return compact({
    id,
    name: stringOr(record.display_name),
    description: stringOr(record.description),
    contextLength: numberOr(record.context_window),
    inputModalities: Array.isArray(record.input_modalities) ? record.input_modalities.filter((m: unknown): m is string => typeof m === "string") : undefined,
    reasoningEfforts: efforts,
    priority: numberOr(record.priority),
    hidden: record.visibility === "hide" || undefined,
  });
}

function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}
function stringOr(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function numberOr(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function normalizeModelIds(payload: unknown): string[] {
  return normalizeModels(payload).map(model => model.id);
}

export async function fetchAnthropicModels(
  account: Account,
  fetchImpl: FetchLike = fetch,
): Promise<DiscoveredModel[]> {
  return fetchModels(ANTHROPIC_MODELS_ENDPOINT, {
    method: "GET",
    headers: {
      authorization: `Bearer ${account.tokens.accessToken}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20",
    },
    signal: AbortSignal.timeout(MODEL_DISCOVERY_TIMEOUT_MS),
  }, fetchImpl);
}

export async function fetchOpenAICodexModels(
  account: OpenAISubscriptionAccount,
  fetchImpl: FetchLike = fetch,
): Promise<DiscoveredModel[]> {
  return fetchModels(OPENAI_CODEX_MODELS_ENDPOINT, {
    method: "GET",
    headers: {
      authorization: `Bearer ${account.accessToken}`,
      accept: "application/json",
    },
    signal: AbortSignal.timeout(MODEL_DISCOVERY_TIMEOUT_MS),
  }, fetchImpl);
}

async function fetchModels(
  url: string,
  init: RequestInit,
  fetchImpl: FetchLike,
): Promise<DiscoveredModel[]> {
  const res = await fetchImpl(url, init);
  if (!res.ok) throw new Error(`Model discovery failed: ${url.split("?")[0]} returned ${res.status}`);
  return normalizeModels(await res.json());
}

function getModelValues(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];

  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.data)) return record.data;
  if (Array.isArray(record.models)) return record.models;
  return [];
}

function getModelId(value: unknown): string | undefined {
  if (typeof value === "string") return normalizeId(value);
  if (!value || typeof value !== "object") return undefined;

  const record = value as Record<string, unknown>;
  return normalizeId(record.id) ?? normalizeId(record.slug) ?? normalizeId(record.name);
}

function normalizeId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
