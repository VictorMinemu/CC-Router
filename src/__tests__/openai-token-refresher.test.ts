import { afterEach, describe, expect, it, vi } from "vitest";
import { needsOpenAIRefresh, prepareOpenAIAccountForRequest, refreshOpenAISubscriptionToken, startOpenAIRefreshLoop } from "../providers/openai/token-refresher.js";

describe("OpenAI subscription token refresher", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refreshes expiring OpenAI subscription tokens and stores rotated refresh token", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 3600,
        token_type: "Bearer",
      }),
    } as Response);

    const account = {
      id: "openai-victor",
      provider: "openai_subscription" as const,
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: Date.now() + 60_000,
      enabled: true,
    };

    expect(needsOpenAIRefresh(account)).toBe(true);
    const ok = await refreshOpenAISubscriptionToken(account);

    expect(ok).toBe(true);
    expect(account.accessToken).toBe("new-access");
    expect(account.refreshToken).toBe("new-refresh");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://auth.openai.com/oauth/token",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("refreshes and persists an expiring account before request forwarding", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 3600,
        token_type: "Bearer",
      }),
    } as Response);

    const accounts = [
      {
        id: "openai-victor",
        provider: "openai_subscription" as const,
        accessToken: "old-access",
        refreshToken: "old-refresh",
        expiresAt: Date.now() + 60_000,
        enabled: true,
      },
    ];
    const save = vi.fn();

    const ok = await prepareOpenAIAccountForRequest(accounts[0], save);

    expect(ok).toBe(true);
    expect(save).toHaveBeenCalledWith(accounts[0]);
    expect(accounts[0].accessToken).toBe("new-access");
  });

  it("does not persist when the account is still fresh", async () => {
    const account = {
      id: "openai-victor",
      provider: "openai_subscription" as const,
      accessToken: "access",
      refreshToken: "refresh",
      expiresAt: Date.now() + 60 * 60 * 1000,
      enabled: true,
    };
    const save = vi.fn();

    const ok = await prepareOpenAIAccountForRequest(account, save);

    expect(ok).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });

  it("starts a background refresh loop and returns a stopper", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 3600,
        token_type: "Bearer",
      }),
    } as Response);
    const account = {
      id: "openai-victor",
      provider: "openai_subscription" as const,
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: Date.now() + 60_000,
      enabled: true,
    };
    const save = vi.fn();

    const stop = startOpenAIRefreshLoop([account], save);
    await vi.runOnlyPendingTimersAsync();
    stop();

    expect(save).toHaveBeenCalled();
    expect(account.accessToken).toBe("new-access");
    vi.useRealTimers();
  });

  it("sends the Codex client_id, which the token endpoint requires", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 3600,
    }), { status: 200 }));
    const account = makeOpenAIAccount();

    await refreshOpenAISubscriptionToken(account);

    const [, init] = fetchMock.mock.calls[0];
    expect((init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toEqual({
      client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
      grant_type: "refresh_token",
      refresh_token: "old-refresh",
      scope: "openid profile email",
    });
  });

  it("marks the account as needing a new login when the refresh token is rejected", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      error: { message: "Could not validate your refresh token.", type: "invalid_request_error", code: "invalid_refresh_token" },
    }), { status: 401 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const account = makeOpenAIAccount();

    const ok = await refreshOpenAISubscriptionToken(account);

    expect(ok).toBe(false);
    expect(account.healthy).toBe(false);
    expect(account.needsLogin).toBe(true);
    expect(account.lastError).toContain("cc-router accounts login-openai --id openai-victor");
  });

  it("treats server errors as transient", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream down", { status: 502 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const account = makeOpenAIAccount();

    const ok = await refreshOpenAISubscriptionToken(account);

    expect(ok).toBe(false);
    expect(account.needsLogin).toBe(false);
    expect(account.lastError).toContain("HTTP 502");
  });

  it("takes the expiry from the access token when expires_in is missing", async () => {
    const exp = Math.floor(Date.now() / 1000) + 7200;
    const jwt = `x.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.y`;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ access_token: jwt }), { status: 200 }));
    const account = makeOpenAIAccount();

    await refreshOpenAISubscriptionToken(account);

    expect(account.expiresAt).toBe(exp * 1000);
    expect(account.refreshToken).toBe("old-refresh");
  });

  it("clears a previous failure once a refresh succeeds", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      access_token: "new-access", expires_in: 3600,
    }), { status: 200 }));
    const account = { ...makeOpenAIAccount(), healthy: false, lastError: "old failure" };

    await refreshOpenAISubscriptionToken(account);

    expect(account.healthy).toBe(true);
    expect(account.lastError).toBeUndefined();
  });

  it("skips accounts that need a new login in the background loop", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const account = { ...makeOpenAIAccount(), needsLogin: true };

    const stop = startOpenAIRefreshLoop([account], vi.fn());
    await vi.runOnlyPendingTimersAsync();
    stop();

    expect(fetchMock).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

function makeOpenAIAccount() {
  return {
    id: "openai-victor",
    provider: "openai_subscription" as const,
    accessToken: "old-access",
    refreshToken: "old-refresh",
    expiresAt: Date.now() + 60_000,
    enabled: true,
  } as import("../providers/openai/token-refresher.js").OpenAISubscriptionAccount;
}
