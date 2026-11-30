// Throwaway spike helper: read the tokens the official CLIs already maintain.
// Never refreshes (refresh tokens rotate and would desync the CLIs) — aborts if expired.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { extractFromKeychain, extractFromCredentialsFile } from "../../src/utils/token-extractor.js";

const MIN_VALIDITY_MS = 5 * 60 * 1000;

function jwtPayload(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
}

export async function claudeAccessToken(): Promise<string> {
  const tokens = (await extractFromKeychain()) ?? extractFromCredentialsFile();
  if (!tokens) throw new Error("No Claude Code credentials found (Keychain or ~/.claude/.credentials.json)");
  if (tokens.expiresAt - Date.now() < MIN_VALIDITY_MS) {
    throw new Error("Claude Code token expires in <5 min: run `claude -p hola` once so the CLI refreshes it");
  }
  return tokens.accessToken;
}

export interface CodexAuth { accessToken: string; accountId: string }

export function codexAuth(): CodexAuth {
  const auth = JSON.parse(readFileSync(join(homedir(), ".codex", "auth.json"), "utf8"));
  const accessToken: string | undefined = auth.tokens?.access_token;
  if (!accessToken) throw new Error("~/.codex/auth.json has no ChatGPT access token");
  const exp = Number(jwtPayload(accessToken).exp) * 1000;
  if (exp - Date.now() < MIN_VALIDITY_MS) {
    throw new Error("Codex token expires in <5 min: run `codex exec hola` once so the CLI refreshes it");
  }
  const claim = jwtPayload(accessToken)["https://api.openai.com/auth"] as { chatgpt_account_id?: string } | undefined;
  const accountId = auth.tokens?.account_id ?? claim?.chatgpt_account_id;
  if (!accountId) throw new Error("No chatgpt account id in auth.json nor in the JWT claim");
  console.log(`codex: account id from ${auth.tokens?.account_id ? "auth.json" : "JWT claim"}; JWT claim present: ${Boolean(claim?.chatgpt_account_id)}`);
  return { accessToken, accountId };
}
