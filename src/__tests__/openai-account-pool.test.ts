import { describe, expect, it } from "vitest";
import { createOpenAIAccountPicker } from "../providers/openai/account-pool.js";

describe("createOpenAIAccountPicker", () => {
  it("returns enabled OpenAI accounts in round-robin order", () => {
    const pick = createOpenAIAccountPicker([
      {
        id: "disabled",
        provider: "openai_subscription",
        accessToken: "access-0",
        refreshToken: "refresh-0",
        expiresAt: 1,
        enabled: false,
      },
      {
        id: "one",
        provider: "openai_subscription",
        accessToken: "access-1",
        refreshToken: "refresh-1",
        expiresAt: 1,
        enabled: true,
      },
      {
        id: "two",
        provider: "openai_subscription",
        accessToken: "access-2",
        refreshToken: "refresh-2",
        expiresAt: 1,
        enabled: true,
      },
    ]);

    expect(pick()?.id).toBe("one");
    expect(pick()?.id).toBe("two");
    expect(pick()?.id).toBe("one");
  });

  it("returns null when no OpenAI account is enabled", () => {
    const pick = createOpenAIAccountPicker([]);
    expect(pick()).toBeNull();
  });

  it("skips accounts that need a new login while another can serve, and counts requests", () => {
    const dead = { id: "dead", provider: "openai_subscription" as const, accessToken: "a", refreshToken: "r", expiresAt: 1, enabled: true, needsLogin: true };
    const ok = { id: "ok", provider: "openai_subscription" as const, accessToken: "a", refreshToken: "r", expiresAt: 1, enabled: true };
    const pick = createOpenAIAccountPicker([dead, ok]);

    expect(pick()?.id).toBe("ok");
    expect(pick()?.id).toBe("ok");
    expect((ok as { requestCount?: number }).requestCount).toBe(2);
  });

  it("still returns a dead account when it is the only one, so the error reaches the caller", () => {
    const dead = { id: "dead", provider: "openai_subscription" as const, accessToken: "a", refreshToken: "r", expiresAt: 1, enabled: true, needsLogin: true };
    expect(createOpenAIAccountPicker([dead])()?.id).toBe("dead");
  });
});
