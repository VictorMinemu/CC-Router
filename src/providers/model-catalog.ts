import type { OpenAISubscriptionAccount } from "./openai/token-refresher.js";
import type { Account } from "../proxy/types.js";
import {
  fetchAnthropicModels,
  fetchOpenAICodexModels,
  type DiscoveredModel,
} from "./model-discovery.js";
import { parseModelRef, type ModelRoutingConfig } from "../protocol/model-ref.js";
import { DEFAULT_IMAGE_DRIVER_MODEL, DEFAULT_IMAGE_MODEL, isImageModel } from "../protocol/image-defaults.js";

/**
 * The models each provider currently offers to the connected subscriptions,
 * fetched live and cached. Every gateway request is checked against it, so a
 * wrong or retired model id is rejected here instead of being sent upstream.
 */

export type CatalogProvider = "anthropic_subscription" | "openai_subscription";

export interface CatalogModel extends DiscoveredModel {
  /** The id clients use: anthropic/<id> or openai/<id>. */
  publicId: string;
  provider: CatalogProvider;
  kind: "chat" | "image";
}

export type ModelResolution =
  | {
    ok: true;
    provider: CatalogProvider;
    /** Canonical prefixed id, safe to hand to the protocol converters. */
    publicId: string;
    upstreamModel: string;
    model?: CatalogModel;
    /** False when the provider catalog could not be fetched and the id was let through unchecked. */
    verified: boolean;
  }
  | {
    ok: false;
    status: 400 | 404;
    code: "model_not_found" | "default_model_not_configured" | "invalid_model";
    message: string;
    suggestions: string[];
  };

type Fetcher<A> = (account: A) => Promise<Array<string | DiscoveredModel>>;

export interface ModelCatalogOptions {
  getAnthropicAccounts: () => Account[];
  getOpenAIAccounts: () => OpenAISubscriptionAccount[];
  prepareOpenAIAccount?: (account: OpenAISubscriptionAccount) => Promise<boolean>;
  /** Refreshes an expiring Claude token before listing models with it. */
  prepareAnthropicAccount?: (account: Account) => Promise<boolean>;
  fetchAnthropicModels?: Fetcher<Account>;
  fetchOpenAIModels?: Fetcher<OpenAISubscriptionAccount>;
  getModelRouting?: () => ModelRoutingConfig;
  /** How long a fetched catalog is trusted. */
  ttlMs?: number;
  /** An unknown id refetches the catalog when it is at least this old (new releases). */
  missRefreshMs?: number;
  /** How long a failed fetch is remembered before trying again. */
  failureRetryMs?: number;
  now?: () => number;
}

interface Snapshot {
  models: Map<string, CatalogModel>;
  /** At least one account answered at some point. */
  ok: boolean;
  /** Last successful fetch. */
  fetchedAt: number;
  /** Last attempt, successful or not. */
  attemptedAt: number;
}

const DEFAULT_TTL_MS = 10 * 60_000;
const DEFAULT_MISS_REFRESH_MS = 60_000;
const DEFAULT_FAILURE_RETRY_MS = 30_000;

export class ModelCatalog {
  private readonly snapshots = new Map<CatalogProvider, Snapshot>();
  private readonly inflight = new Map<CatalogProvider, Promise<Snapshot>>();
  private readonly now: () => number;

  constructor(private readonly opts: ModelCatalogOptions) {
    this.now = opts.now ?? Date.now;
  }

  private routing(): ModelRoutingConfig {
    return this.opts.getModelRouting?.() ?? {};
  }

  /** Every model the subscriptions can use right now, chat and image. */
  async list(): Promise<CatalogModel[]> {
    const [anthropic, openai] = await Promise.all([
      this.snapshot("anthropic_subscription"),
      this.snapshot("openai_subscription"),
    ]);
    const models = [...anthropic.models.values(), ...openai.models.values()];
    if (openai.ok) models.push(...this.imageModels());
    return models.sort((a, b) => a.publicId.localeCompare(b.publicId));
  }

  /** Codex model that drives the image tool: the configured default, else the provider's first choice. */
  async imageDriverModel(): Promise<string> {
    const openai = await this.snapshot("openai_subscription");
    const configured = this.routing().openAIDefaultModel;
    if (configured && (openai.models.has(configured) || !openai.ok)) return configured;
    if (openai.models.has(DEFAULT_IMAGE_DRIVER_MODEL) || !openai.ok) return DEFAULT_IMAGE_DRIVER_MODEL;
    const preferred = [...openai.models.values()]
      .filter(model => !model.hidden)
      .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity))[0];
    return preferred?.id ?? DEFAULT_IMAGE_DRIVER_MODEL;
  }

  /** Resolves a chat model id (aliases, defaults, shorthand) and checks it exists. */
  async resolve(model: string | undefined): Promise<ModelResolution> {
    const first = await this.resolveOnce(model);
    if (first.ok || first.code !== "model_not_found") return first;
    // A model released since the last fetch: look again before refusing.
    const refreshed = await this.refreshStale();
    return refreshed ? this.resolveOnce(model) : first;
  }

  /** Resolves the model of an image generation request. */
  resolveImage(model: string | undefined): ModelResolution {
    const id = (model?.trim() || DEFAULT_IMAGE_MODEL).replace(/^openai\//, "");
    const known = this.imageModels();
    const match = known.find(entry => entry.id === id);
    if (match) {
      return { ok: true, provider: "openai_subscription", publicId: match.publicId, upstreamModel: id, model: match, verified: true };
    }
    // Few image models exist, so name them all.
    const failure = notFound(model ?? id, [], "image model") as Extract<ModelResolution, { ok: false }>;
    const suggestions = known.map(entry => entry.publicId);
    return { ...failure, suggestions, message: failure.message.replace(" GET /v1/models", ` Available: ${suggestions.join(", ")}. GET /v1/models`) };
  }

  private imageModels(): CatalogModel[] {
    const ids = this.routing().imageModels?.length ? this.routing().imageModels! : [DEFAULT_IMAGE_MODEL];
    return [...new Set(ids.map(id => id.replace(/^openai\//, "")))].map(id => ({
      id,
      publicId: `openai/${id}`,
      provider: "openai_subscription" as const,
      kind: "image" as const,
      name: id,
      inputModalities: ["text"],
    }));
  }

  private async resolveOnce(model: string | undefined): Promise<ModelResolution> {
    const routing = this.routing();
    const requested = model?.trim() ?? "";
    if (model !== undefined && !requested) {
      return { ok: false, status: 400, code: "invalid_model", message: "model must be a non-empty string", suggestions: [] };
    }

    if (!requested) {
      // No model given: the configured Claude default, else the newest Sonnet.
      return routing.anthropicDefaultModel
        ? this.lookup("anthropic_subscription", routing.anthropicDefaultModel, routing.anthropicDefaultModel)
        : this.resolveOnce("claude/sonnet");
    }
    if (requested === "claude/default") {
      if (!routing.anthropicDefaultModel) return noDefault("claude/default", "Claude");
      return this.lookup("anthropic_subscription", routing.anthropicDefaultModel, requested);
    }
    if (requested === "openai/default") {
      const target = routing.openAIAliases?.["default"] ?? routing.openAIDefaultModel;
      if (!target) return noDefault("openai/default", "OpenAI");
      return this.lookup("openai_subscription", target, requested);
    }

    // claude/sonnet, claude/opus, …: the newest model of that line, unless an alias pins one.
    const family = /^claude\/([a-z]+)$/.exec(requested)?.[1];
    if (family && !routing.anthropicAliases?.[requested]) {
      const anthropic = await this.snapshot("anthropic_subscription");
      if (anthropic.ok) {
        const newest = newestOfFamily(anthropic.models, family);
        if (newest) return found(newest);
        return notFound(requested, await this.publicIds(), "model");
      }
    }

    const parsed = parseModelRef(requested, routing);
    const provider: CatalogProvider = parsed.provider === "anthropic_subscription" ? "anthropic_subscription" : "openai_subscription";

    if (provider === "openai_subscription" && isImageModel(parsed.upstreamModel)) {
      return this.resolveImage(parsed.upstreamModel);
    }

    const direct = await this.lookup(provider, parsed.upstreamModel, requested);
    if (requested.includes("/") || (direct.ok && direct.verified)) return direct;

    // A bare id that is not a known Claude model may be an OpenAI one (gpt-6.2-sol).
    // This also covers an unverified Claude lookup, e.g. no Claude account at all.
    if (isImageModel(requested)) return this.resolveImage(requested);
    const openai = await this.snapshot("openai_subscription");
    const match = openai.models.get(routing.openAIAliases?.[requested] ?? requested);
    return match ? found(match) : direct;
  }

  private async lookup(provider: CatalogProvider, upstreamModel: string, requested: string): Promise<ModelResolution> {
    const snapshot = await this.snapshot(provider);
    const match = snapshot.models.get(upstreamModel);
    if (match) return found(match);
    if (!snapshot.ok) {
      // No account of that provider at all: nothing could serve the model.
      const accounts = provider === "anthropic_subscription" ? this.opts.getAnthropicAccounts() : this.opts.getOpenAIAccounts();
      if (accounts.length === 0) return notFound(requested, await this.publicIds(), "model");
      // The catalog is unreachable; the provider itself will judge the id.
      const prefix = provider === "anthropic_subscription" ? "anthropic" : "openai";
      return { ok: true, provider, publicId: `${prefix}/${upstreamModel}`, upstreamModel, verified: false };
    }
    return notFound(requested, await this.publicIds(), "model");
  }

  private async publicIds(): Promise<string[]> {
    return (await this.list()).map(model => model.publicId);
  }

  private async snapshot(provider: CatalogProvider): Promise<Snapshot> {
    const current = this.snapshots.get(provider);
    if (current) {
      const fresh = current.ok && this.now() - current.fetchedAt < (this.opts.ttlMs ?? DEFAULT_TTL_MS);
      const backingOff = this.now() - current.attemptedAt < (this.opts.failureRetryMs ?? DEFAULT_FAILURE_RETRY_MS);
      if (fresh || backingOff) return current;
    }
    return this.refresh(provider);
  }

  /** Refetches catalogs old enough to be missing a new release. */
  private async refreshStale(): Promise<boolean> {
    const minAge = this.opts.missRefreshMs ?? DEFAULT_MISS_REFRESH_MS;
    const stale = (["anthropic_subscription", "openai_subscription"] as const).filter(provider => {
      const snapshot = this.snapshots.get(provider);
      return snapshot?.ok && this.now() - snapshot.attemptedAt >= minAge;
    });
    await Promise.all(stale.map(provider => this.refresh(provider)));
    return stale.length > 0;
  }

  private refresh(provider: CatalogProvider): Promise<Snapshot> {
    const pending = this.inflight.get(provider);
    if (pending) return pending;
    const run = this.fetchProvider(provider)
      .then(models => {
        const now = this.now();
        const previous = this.snapshots.get(provider);
        // When every account fails, keep the last good catalog and retry later.
        const snapshot: Snapshot = models
          ? { models, ok: true, fetchedAt: now, attemptedAt: now }
          : { models: previous?.models ?? new Map(), ok: previous?.ok ?? false, fetchedAt: previous?.fetchedAt ?? 0, attemptedAt: now };
        this.snapshots.set(provider, snapshot);
        return snapshot;
      })
      .finally(() => this.inflight.delete(provider));
    this.inflight.set(provider, run);
    return run;
  }

  /** null when no account could list models. */
  private async fetchProvider(provider: CatalogProvider): Promise<Map<string, CatalogModel> | null> {
    const results = provider === "anthropic_subscription"
      ? await Promise.allSettled(this.opts.getAnthropicAccounts()
        .filter(account => account.enabled !== false)
        .map(async account => {
          if (this.opts.prepareAnthropicAccount && !await this.opts.prepareAnthropicAccount(account)) {
            throw new Error(`Anthropic account ${account.id} could not refresh its token`);
          }
          return (this.opts.fetchAnthropicModels ?? fetchAnthropicModels)(account);
        }))
      : await Promise.allSettled(this.opts.getOpenAIAccounts()
        .filter(account => account.enabled !== false)
        .map(async account => {
          if (this.opts.prepareOpenAIAccount && !await this.opts.prepareOpenAIAccount(account)) {
            throw new Error(`OpenAI account ${account.id} could not refresh its token`);
          }
          return (this.opts.fetchOpenAIModels ?? fetchOpenAICodexModels)(account);
        }));

    const answered = results.filter((r): r is PromiseFulfilledResult<Array<string | DiscoveredModel>> => r.status === "fulfilled");
    if (answered.length === 0) return null;
    const prefix = provider === "anthropic_subscription" ? "anthropic" : "openai";
    const models = new Map<string, CatalogModel>();
    for (const value of answered.flatMap(r => r.value)) {
      const model = typeof value === "string" ? { id: value } : value;
      if (!model?.id || models.has(model.id)) continue;
      models.set(model.id, { ...model, publicId: `${prefix}/${model.id}`, provider, kind: "chat" });
    }
    return models;
  }
}

function found(model: CatalogModel): ModelResolution {
  return { ok: true, provider: model.provider, publicId: model.publicId, upstreamModel: model.id, model, verified: true };
}

function noDefault(id: string, provider: string): ModelResolution {
  return {
    ok: false,
    status: 404,
    code: "default_model_not_configured",
    message: `"${id}" has no ${provider} default model configured. Configure one (cc-router configure-models) or use a concrete model id from GET /v1/models.`,
    suggestions: [],
  };
}

function notFound(requested: string, candidates: string[], what: string): ModelResolution {
  const suggestions = closest(requested, candidates);
  const hint = suggestions.length ? ` Did you mean ${suggestions.map(s => `"${s}"`).join(" or ")}?` : "";
  return {
    ok: false,
    status: 404,
    code: "model_not_found",
    message: `The ${what} "${requested}" is not available on the connected subscriptions.${hint} GET /v1/models lists the available models.`,
    suggestions,
  };
}

/** Line (sonnet, opus, …) from the provider, or from the id when it does not say. */
function familyOf(model: CatalogModel): string | undefined {
  return model.family ?? /^claude-([a-z]+)-/.exec(model.id)?.[1];
}

function newestOfFamily(models: Map<string, CatalogModel>, family: string): CatalogModel | undefined {
  const candidates = [...models.values()].filter(model => familyOf(model) === family);
  const pick = (list: CatalogModel[]) => list.sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || b.id.localeCompare(a.id))[0];
  return pick(candidates.filter(model => !model.deprecated)) ?? pick(candidates);
}

function comparable(id: string): string {
  return id.toLowerCase().replace(/^(anthropic|openai)\//, "").replace(/(\d)\.(?=\d)/g, "$1-");
}

/** Up to three ids that look like a typo of the requested one. */
function closest(requested: string, candidates: string[]): string[] {
  const target = comparable(requested);
  if (!target) return [];
  const scored = candidates
    .map(candidate => ({ candidate, score: editDistance(target, comparable(candidate)) }))
    .filter(({ score }) => score <= Math.max(2, Math.floor(target.length / 6)));
  const best = Math.min(...scored.map(({ score }) => score));
  return scored
    .filter(({ score }) => score <= best + 1)
    .sort((a, b) => a.score - b.score || a.candidate.localeCompare(b.candidate))
    .slice(0, 3)
    .map(({ candidate }) => candidate);
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length];
}
