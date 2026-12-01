import { describe, expect, it, vi } from "vitest";
import { createHash } from "crypto";
import {
  CLAUDE_MANUAL_REDIRECT_URI,
  createClaudeLoginRequest,
  exchangeClaudeAuthCode,
  parseClaudeAuthCode,
} from "../providers/anthropic/oauth-login.js";

describe("Claude code login", () => {
  it("builds the manual-code authorize URL with a S256 PKCE challenge", () => {
    const request = createClaudeLoginRequest();
    const url = new URL(request.url);

    expect(url.origin + url.pathname).toBe("https://claude.com/cai/oauth/authorize");
    expect(url.searchParams.get("code")).toBe("true");
    expect(url.searchParams.get("client_id")).toBe("9d1c250a-e61b-44d9-88ed-5944d1962f5e");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("redirect_uri")).toBe(CLAUDE_MANUAL_REDIRECT_URI);
    expect(url.searchParams.get("scope")).toBe("user:profile user:inference user:sessions:claude_code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe(request.state);
    expect(url.searchParams.get("code_challenge")).toBe(
      createHash("sha256").update(request.codeVerifier).digest("base64url"),
    );
  });

  it("uses a fresh verifier and state for every login", () => {
    const a = createClaudeLoginRequest();
    const b = createClaudeLoginRequest();
    expect(a.codeVerifier).not.toBe(b.codeVerifier);
    expect(a.state).not.toBe(b.state);
  });

  it("accepts code#state, a bare code, or the full callback URL", () => {
    expect(parseClaudeAuthCode("  abc#st  ", "st")).toBe("abc");
    expect(parseClaudeAuthCode("abc", "st")).toBe("abc");
    expect(parseClaudeAuthCode(`${CLAUDE_MANUAL_REDIRECT_URI}?code=abc&state=st`, "st")).toBe("abc");
  });

  it("rejects a code from another login attempt", () => {
    expect(() => parseClaudeAuthCode("abc#other", "st")).toThrow(/different login attempt/);
  });

  it("exchanges the code and returns rotated-ready tokens", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      access_token: "sk-ant-oat01-new",
      refresh_token: "sk-ant-ort01-new",
      expires_in: 28_800,
      scope: "user:inference user:profile",
      account: { email_address: "someone@example.com" },
    }), { status: 200 }));

    const result = await exchangeClaudeAuthCode({
      code: "abc", codeVerifier: "verifier", state: "st", fetchImpl, now: () => 1_000,
    });

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://claude.ai/v1/oauth/token");
    expect(JSON.parse(init.body)).toEqual({
      grant_type: "authorization_code",
      code: "abc",
      redirect_uri: CLAUDE_MANUAL_REDIRECT_URI,
      client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
      code_verifier: "verifier",
      state: "st",
    });
    expect(result).toEqual({
      tokens: {
        accessToken: "sk-ant-oat01-new",
        refreshToken: "sk-ant-ort01-new",
        expiresAt: 1_000 + 28_800_000,
        scopes: ["user:inference", "user:profile"],
      },
      email: "someone@example.com",
    });
  });

  it("explains a rejected code", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: "invalid_grant", error_description: "Invalid 'code' in request." }),
      { status: 400 },
    ));

    await expect(exchangeClaudeAuthCode({ code: "x", codeVerifier: "v", state: "s", fetchImpl }))
      .rejects.toThrow(/single-use and expires quickly/);
  });
});
