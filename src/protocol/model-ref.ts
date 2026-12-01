export type ProviderKind = "anthropic_subscription" | "openai_subscription" | "openai_api_key";

export interface ParsedModelRef {
  provider: ProviderKind;
  publicModel: string;
  upstreamModel: string;
}

export interface ModelRoutingConfig {
  anthropicDefaultModel?: string;
  openAIDefaultModel?: string;
  anthropicAliases?: Record<string, string>;
  openAIAliases?: Record<string, string>;
  /** Image models the Codex image tool accepts; the provider does not list them. */
  imageModels?: string[];
}

const CLAUDE_ALIASES: Record<string, string> = {
  "claude/sonnet": "claude-sonnet-4-5",
  "claude/opus": "claude-opus-4-1",
};

/**
 * OpenRouter writes Claude versions with dots (claude-sonnet-4.6); Anthropic
 * uses dashes (claude-sonnet-4-6). Accept both.
 */
function anthropicModelId(model: string): string {
  return model.startsWith("claude-") ? model.replace(/(\d)\.(?=\d)/g, "$1-") : model;
}

function cleanModel(model: string | undefined): string | undefined {
  const trimmed = model?.trim();
  return trimmed ? trimmed : undefined;
}

export function parseModelRef(model: string | undefined, config: ModelRoutingConfig = {}): ParsedModelRef {
  const publicModel = cleanModel(model) ?? cleanModel(config.anthropicDefaultModel) ?? "claude/sonnet";

  if (publicModel.startsWith("openai/")) {
    const openAIModel = publicModel.slice("openai/".length);
    const defaultOpenAIModel = cleanModel(config.openAIDefaultModel);
    return {
      provider: "openai_subscription",
      publicModel,
      upstreamModel: config.openAIAliases?.[openAIModel]
        ?? (openAIModel === "default" && defaultOpenAIModel ? defaultOpenAIModel : openAIModel),
    };
  }

  if (publicModel.startsWith("anthropic/")) {
    const anthropicModel = publicModel.slice("anthropic/".length);
    return {
      provider: "anthropic_subscription",
      publicModel,
      upstreamModel: config.anthropicAliases?.[publicModel]
        ?? config.anthropicAliases?.[anthropicModel]
        ?? anthropicModelId(anthropicModel),
    };
  }

  return {
    provider: "anthropic_subscription",
    publicModel,
    upstreamModel: config.anthropicAliases?.[publicModel] ?? CLAUDE_ALIASES[publicModel] ?? anthropicModelId(publicModel),
  };
}
