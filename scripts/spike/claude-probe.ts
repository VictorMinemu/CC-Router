// Throwaway spike: probe what Anthropic requires from an OAuth (subscription) token.
// Uses the Claude Code CLI's own token, read-only. Output: spike-out/claude-probe.json.
import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { claudeAccessToken } from "./creds.js";

const ENDPOINT = "https://api.anthropic.com/v1/messages";
const MODELS = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" };
const DROP_HEADERS = new Set([
  "authorization", "content-length", "host", "connection", "accept-encoding", "x-claude-code-session-id",
]);
const RED_SQUARE_B64 = readFileSync(new URL("./fixtures/red-square.png", import.meta.url)).toString("base64");
const PUBLIC_PNG = "https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png";

interface Result {
  case: string; model: string; status: number; outcome: "ok" | "rejected";
  unifiedHeaders: boolean; unifiedStatus?: string; error?: string; note?: string;
}

const fingerprint = JSON.parse(readFileSync("spike-out/fingerprints/claude-code.json", "utf8"));
const main = fingerprint.requests.at(-1);
const capturedHeaders: Record<string, string> = Object.fromEntries(
  Object.entries(main.headers as Record<string, string>).filter(([k]) => !DROP_HEADERS.has(k.toLowerCase())),
);
const BILLING_BLOCK: string = main.body.system[0].text;
const SDK_LINE: string = main.body.system[1].text;
if (!BILLING_BLOCK.startsWith("x-anthropic-billing-header:")) {
  throw new Error("fingerprint system[0] is not the billing header block");
}

const token = await claudeAccessToken();
const sessionId = randomUUID();

const identityHeaders = (): Record<string, string> => ({
  ...capturedHeaders, authorization: `Bearer ${token}`,
  "x-claude-code-session-id": sessionId, "content-type": "application/json",
});
const minimalHeaders = (): Record<string, string> => ({
  authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01",
  "anthropic-beta": "oauth-2025-04-20", "content-type": "application/json",
});
const sys = (...texts: string[]) => texts.map((text) => ({ type: "text", text }));
const IDENTITY_SYSTEM = sys(BILLING_BLOCK, SDK_LINE);

const results: Result[] = [];
const lastJson: Record<string, any> = {};

async function run(name: string, model: string, body: Record<string, unknown>, headers = identityHeaders()) {
  const res = await fetch(ENDPOINT, {
    method: "POST", headers,
    body: JSON.stringify({ model, max_tokens: 64, ...body }),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = undefined; }
  lastJson[name] = json;
  const unified = [...res.headers.keys()].filter((k) => k.startsWith("anthropic-ratelimit-unified-"));
  const r: Result = {
    case: name, model, status: res.status, outcome: res.ok ? "ok" : "rejected",
    unifiedHeaders: unified.length > 0,
    unifiedStatus: res.headers.get("anthropic-ratelimit-unified-status") ?? undefined,
  };
  if (!res.ok) r.error = text.slice(0, 400);
  else r.note = `stop=${json?.stop_reason}; blocks=${(json?.content ?? []).map((b: any) => b.type).join(",")}`;
  results.push(r);
  console.log([r.case, r.model, r.status, r.outcome,
    `unified=${r.unifiedHeaders}${r.unifiedStatus ? `(${r.unifiedStatus})` : ""}`,
    (r.error ?? r.note ?? "").slice(0, 150)].join(" | "));
  return { r, json };
}

const hola = { messages: [{ role: "user", content: "Responde solo: hola" }] };
const weatherTool = {
  name: "get_weather", description: "Get weather for a city",
  input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
};
const describe = (source: Record<string, unknown>) => ({
  messages: [{ role: "user", content: [
    { type: "image", source }, { type: "text", text: "Describe la imagen en una frase." },
  ] }],
});

const first = await run("identity_full", MODELS.sonnet, { system: IDENTITY_SYSTEM, ...hola });
if (first.r.outcome !== "ok") {
  writeFileSync("spike-out/claude-probe.json", JSON.stringify(results, null, 2));
  console.error("ABORT: identity_full failed on sonnet — check the token / fingerprint first");
  process.exit(1);
}
await run("identity_full", MODELS.haiku, { system: IDENTITY_SYSTEM, ...hola });
await run("identity_full", MODELS.opus, { system: IDENTITY_SYSTEM, ...hola });
for (const model of Object.values(MODELS)) {
  await run("minimal_oauth_beta", model, hola, minimalHeaders());
}
await run("headers_no_system_prefix", MODELS.sonnet, hola);
await run("headers_sdk_line_no_billing", MODELS.sonnet, { system: sys(SDK_LINE), ...hola });
await run("minimal_headers_with_identity_system", MODELS.sonnet, { system: IDENTITY_SYSTEM, ...hola }, minimalHeaders());
await run("prefix_plus_client_system", MODELS.sonnet, {
  system: [...IDENTITY_SYSTEM, ...sys("Eres un asistente de correos.")], ...hola,
});
await run("image_base64", MODELS.sonnet, { system: IDENTITY_SYSTEM, ...describe({ type: "base64", media_type: "image/png", data: RED_SQUARE_B64 }) });
await run("image_url", MODELS.sonnet, { system: IDENTITY_SYSTEM, ...describe({ type: "url", url: PUBLIC_PNG }) });
await run("tool_web_search", MODELS.sonnet, {
  system: IDENTITY_SYSTEM, max_tokens: 512,
  tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }],
  messages: [{ role: "user", content: "¿Qué día es hoy? Búscalo." }],
});
await run("forced_tool_json", MODELS.sonnet, {
  system: IDENTITY_SYSTEM,
  tools: [{ name: "responder", description: "Devuelve la respuesta", input_schema: { type: "object", properties: { saludo: { type: "string" } }, required: ["saludo"] } }],
  tool_choice: { type: "tool", name: "responder" }, messages: [{ role: "user", content: "Saluda" }],
});

// Thinking + tool round trip: does Anthropic require the signed thinking block back?
const thinkingBody = {
  system: IDENTITY_SYSTEM, max_tokens: 2048,
  thinking: { type: "enabled", budget_tokens: 1024 }, tools: [weatherTool],
};
const question = { role: "user", content: "¿Qué tiempo hace en Madrid? Usa la herramienta." };
const turn1 = await run("thinking_tool_turn1", MODELS.sonnet, { ...thinkingBody, messages: [question] });
const content: any[] = turn1.json?.content ?? [];
const toolUse = content.find((b) => b.type === "tool_use");
const thinkingCount = content.filter((b) => b.type === "thinking" || b.type === "redacted_thinking").length;
if (toolUse) {
  const toolResult = { role: "user", content: [{ type: "tool_result", tool_use_id: toolUse.id, content: "22C, soleado" }] };
  const signed = await run("thinking_tool_roundtrip_signed", MODELS.sonnet, {
    ...thinkingBody, messages: [question, { role: "assistant", content }, toolResult],
  });
  signed.r.note = `${signed.r.note ?? ""}; thinking blocks returned=${thinkingCount}`;
  const stripped = content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
  await run("thinking_tool_roundtrip_unsigned", MODELS.sonnet, {
    ...thinkingBody, messages: [question, { role: "assistant", content: stripped }, toolResult],
  });
} else {
  results.push({ case: "thinking_tool_roundtrip_signed", model: MODELS.sonnet, status: 0, outcome: "rejected", unifiedHeaders: false, error: "turn1 produced no tool_use" });
}

writeFileSync("spike-out/claude-probe.json", JSON.stringify(results, null, 2));
console.log(`\n${results.length} cases -> spike-out/claude-probe.json`);
