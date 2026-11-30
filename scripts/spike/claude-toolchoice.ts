// Throwaway: characterize tool_choice support on subscription models (json_schema emulation depends on it).
import { readFileSync } from "node:fs";
import { claudeAccessToken } from "./creds.js";
const fp = JSON.parse(readFileSync("spike-out/fingerprints/claude-code.json", "utf8")).requests.at(-1);
const SDK_LINE = fp.body.system[1].text;
const token = await claudeAccessToken();
const H = () => ({ authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20", "content-type": "application/json" });
const tool = { name: "responder", description: "Responde en JSON", input_schema: { type: "object", properties: { saludo: { type: "string" } }, required: ["saludo"] } };
async function t(label: string, model: string, tool_choice: any) {
  const body: any = { model, max_tokens: 256, system: [{ type: "text", text: SDK_LINE }], tools: [tool], messages: [{ role: "user", content: "Saluda" }] };
  if (tool_choice) body.tool_choice = tool_choice;
  const res = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: H(), body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  const j: any = await res.json().catch(() => undefined);
  console.log(`${label.padEnd(26)} ${model.padEnd(18)} -> ${res.status} ${res.ok ? "stop="+j?.stop_reason+" blocks="+(j?.content??[]).map((b:any)=>b.type).join(",") : (j?.error?.message??"").slice(0,90)}`);
}
for (const m of ["claude-sonnet-5-5", "claude-opus-5-5"]) {
  await t("tool_choice=auto", m, { type: "auto" });
  await t("tool_choice=any", m, { type: "any" });
  await t("tool_choice=tool(responder)", m, { type: "tool", name: "responder" });
  await t("tool_choice=none", m, { type: "none" });
  await t("no_tool_choice", m, undefined);
}
