import type { ChatCompletionRequest, ReasoningDetail, ReasoningEffort } from "./chat-completions-types.js";

/**
 * OpenRouter's `reasoning` parameter (plus the `reasoning_effort` and
 * `include_reasoning` shorthands), resolved once and mapped per provider.
 */

export const ANTHROPIC_REASONING_FORMAT = "anthropic-claude-v1";
export const OPENAI_REASONING_FORMAT = "openai-responses-v1";

export const REASONING_EFFORTS: ReadonlySet<string> = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

export interface ReasoningPlan {
  enabled: boolean;
  effort?: Exclude<ReasoningEffort, "none">;
  maxTokens?: number;
  /** Reason, but do not return the reasoning text. */
  exclude: boolean;
}

/** null when the client did not ask for anything: the provider default applies. */
export function reasoningPlan(req: ChatCompletionRequest): ReasoningPlan | null {
  const config = req.reasoning;
  const effort = config?.effort ?? req.reasoning_effort;
  if (config === undefined && req.reasoning_effort === undefined && req.include_reasoning === undefined) return null;

  const exclude = config?.exclude === true || req.include_reasoning === false;
  const enabled = config?.enabled !== false && effort !== "none";
  if (!enabled) return { enabled: false, exclude };

  const maxTokens = typeof config?.max_tokens === "number" ? config.max_tokens : undefined;
  const chosen = effort as ReasoningPlan["effort"] | undefined;
  return { enabled: true, exclude, ...(maxTokens !== undefined ? { maxTokens } : {}), effort: chosen ?? (maxTokens === undefined ? "medium" : undefined) };
}

export function validateReasoning(req: ChatCompletionRequest): string | null {
  const config = req.reasoning as unknown;
  if (config !== undefined && (config === null || typeof config !== "object" || Array.isArray(config))) return "reasoning must be an object";
  const effort = req.reasoning?.effort ?? req.reasoning_effort;
  if (effort !== undefined && !REASONING_EFFORTS.has(effort)) {
    return "reasoning.effort must be one of none, minimal, low, medium, high, xhigh, max";
  }
  const maxTokens = req.reasoning?.max_tokens;
  if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 0)) return "reasoning.max_tokens must be a non-negative integer";
  return null;
}

// ─── Claude ──────────────────────────────────────────────────────────────────

const CLAUDE_BUDGET_BY_EFFORT: Record<NonNullable<ReasoningPlan["effort"]>, number> = {
  minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 24576, max: 32000,
};
const CLAUDE_MIN_BUDGET = 1024;
const CLAUDE_REASONING_MAX_TOKENS = 16000;

export interface ClaudeThinkingParams {
  thinking: Record<string, unknown>;
  output_config?: { effort: string };
  max_tokens: number;
}

/**
 * Newer Claude models take adaptive thinking with an effort level; an explicit
 * token budget uses classic budgeted thinking. Models without adaptive support
 * are retried with {@link claudeBudgetFallback}.
 */
export function claudeThinking(plan: ReasoningPlan, requestedMaxTokens: number | undefined): ClaudeThinkingParams | null {
  if (!plan.enabled) return null;
  const display = plan.exclude ? {} : { display: "summarized" };
  if (plan.maxTokens !== undefined) {
    const budget = Math.max(CLAUDE_MIN_BUDGET, plan.maxTokens);
    return { thinking: { type: "enabled", budget_tokens: budget, ...display }, max_tokens: maxTokensAbove(budget, requestedMaxTokens) };
  }
  const effort = plan.effort === "minimal" ? "low" : plan.effort ?? "medium";
  return {
    thinking: { type: "adaptive", ...display },
    output_config: { effort },
    max_tokens: requestedMaxTokens ?? CLAUDE_REASONING_MAX_TOKENS,
  };
}

/** Rewrites an adaptive-thinking request for models that only support budgets. */
export function claudeBudgetFallback<T extends { thinking?: any; output_config?: any; max_tokens?: number }>(body: T, requestedMaxTokens: number | undefined): T {
  const effort = (body.output_config?.effort ?? "medium") as keyof typeof CLAUDE_BUDGET_BY_EFFORT;
  const budget = CLAUDE_BUDGET_BY_EFFORT[effort] ?? CLAUDE_BUDGET_BY_EFFORT.medium;
  const { output_config: _dropped, ...rest } = body;
  const display = body.thinking?.display ? { display: body.thinking.display } : {};
  return { ...rest, thinking: { type: "enabled", budget_tokens: budget, ...display }, max_tokens: maxTokensAbove(budget, requestedMaxTokens) } as T;
}

export function isAdaptiveUnsupported(status: number, message: string): boolean {
  return status === 400 && /adaptive thinking is not supported/i.test(message);
}

/** Budgeted thinking requires max_tokens > budget; the client's limit is kept for the answer. */
function maxTokensAbove(budget: number, requested: number | undefined): number {
  if (requested === undefined) return Math.max(CLAUDE_REASONING_MAX_TOKENS, budget + 4096);
  return requested > budget ? requested : budget + requested;
}

/** Thinking blocks the client sent back with an earlier assistant turn. */
export function claudeThinkingBlocks(details: ReasoningDetail[] | undefined): any[] {
  return (details ?? []).flatMap((detail): any[] => {
    if (detail.format && detail.format !== ANTHROPIC_REASONING_FORMAT) return [];
    if (detail.type === "reasoning.text" && detail.signature) return [{ type: "thinking", thinking: detail.text ?? "", signature: detail.signature }];
    if (detail.type === "reasoning.encrypted" && detail.data) return [{ type: "redacted_thinking", data: detail.data }];
    return [];
  });
}

export function claudeReasoningDetails(content: any[]): ReasoningDetail[] {
  const details: ReasoningDetail[] = [];
  for (const block of content) {
    if (block.type === "thinking") {
      details.push({ type: "reasoning.text", text: block.thinking ?? "", signature: block.signature ?? null, format: ANTHROPIC_REASONING_FORMAT, index: details.length });
    } else if (block.type === "redacted_thinking") {
      details.push({ type: "reasoning.encrypted", data: block.data, format: ANTHROPIC_REASONING_FORMAT, index: details.length });
    }
  }
  return details;
}

// ─── Codex (OpenAI Responses) ────────────────────────────────────────────────

/** Codex models accept none, low, medium, high, xhigh and max ("minimal" is rejected). */
export function codexReasoning(plan: ReasoningPlan): { reasoning: { effort: string; summary?: "auto" }; include?: string[] } {
  if (!plan.enabled) return { reasoning: { effort: "none" } };
  const effort = plan.effort === "minimal" ? "low" : plan.effort ?? effortForBudget(plan.maxTokens ?? 0);
  return {
    reasoning: { effort, ...(plan.exclude ? {} : { summary: "auto" as const }) },
    include: ["reasoning.encrypted_content"],
  };
}

function effortForBudget(tokens: number): string {
  if (tokens <= 2048) return "low";
  if (tokens <= 8192) return "medium";
  return "high";
}

/** Encrypted reasoning items the client sent back with an earlier assistant turn. */
export function codexReasoningItems(details: ReasoningDetail[] | undefined): any[] {
  return (details ?? []).flatMap((detail): any[] => {
    if (detail.type !== "reasoning.encrypted" || detail.format !== OPENAI_REASONING_FORMAT || !detail.data) return [];
    return [{ type: "reasoning", ...(detail.id ? { id: detail.id } : {}), summary: [], encrypted_content: detail.data }];
  });
}

export function codexReasoningDetails(output: any[]): { text: string; details: ReasoningDetail[] } {
  const details: ReasoningDetail[] = [];
  const texts: string[] = [];
  for (const item of output) {
    if (item.type !== "reasoning") continue;
    for (const part of item.summary ?? []) {
      if (typeof part?.text !== "string" || !part.text) continue;
      texts.push(part.text);
      details.push({ type: "reasoning.summary", summary: part.text, format: OPENAI_REASONING_FORMAT, index: details.length, id: item.id ?? null });
    }
    if (item.encrypted_content) {
      details.push({ type: "reasoning.encrypted", data: item.encrypted_content, format: OPENAI_REASONING_FORMAT, index: details.length, id: item.id ?? null });
    }
  }
  return { text: texts.join("\n\n"), details };
}
