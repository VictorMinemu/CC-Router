// Throwaway: confirm the 429 is request-shape-based (no system prefix) not transient rate limiting,
// by alternating identity vs no-identity requests several times.
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { claudeAccessToken } from "./creds.js";
const fp = JSON.parse(readFileSync("spike-out/fingerprints/claude-code.json", "utf8")).requests.at(-1);
const SDK_LINE = fp.body.system[1].text;
const token = await claudeAccessToken();
const H = () => ({ authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "content-type": "application/json" });
async function one(label: string, withSystem: boolean) {
  const body: any = { model: "claude-haiku-5-5", max_tokens: 16, messages: [{ role: "user", content: "di hola" }] };
  if (withSystem) body.system = [{ type: "text", text: SDK_LINE }];
  const res = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: H(), body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  console.log(`${label.padEnd(18)} system=${withSystem} -> ${res.status} unified=${[...res.headers.keys()].some(k=>k.startsWith("anthropic-ratelimit-unified-"))}`);
}
for (let i = 0; i < 3; i++) { await one(`round${i}-no-sys`, false); await one(`round${i}-with-sys`, true); }
