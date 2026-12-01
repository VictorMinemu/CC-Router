import type { OpenAISubscriptionAccount } from "./token-refresher.js";

/**
 * Round-robin over enabled accounts. Accounts whose refresh token was rejected
 * are skipped while any other account can serve, so one dead login does not
 * fail every other request.
 */
export function createOpenAIAccountPicker(
  accounts: OpenAISubscriptionAccount[],
): () => OpenAISubscriptionAccount | null {
  let index = 0;

  return () => {
    const enabled = accounts.filter(account => account.enabled);
    if (enabled.length === 0) return null;
    const usable = enabled.filter(account => account.needsLogin !== true);
    const candidates = usable.length > 0 ? usable : enabled;

    const account = candidates[index % candidates.length];
    index = (index + 1) % candidates.length;
    account.requestCount = (account.requestCount ?? 0) + 1;
    account.lastUsed = Date.now();
    return account;
  };
}
