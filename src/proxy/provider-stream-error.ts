import type { OpenAIUsage } from "./openai-usage.js";

export class ProviderStreamError extends Error {
  constructor(message: string, readonly usage: OpenAIUsage) {
    super(message);
    this.name = "ProviderStreamError";
  }
}
