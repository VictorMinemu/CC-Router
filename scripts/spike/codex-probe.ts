// Throwaway spike: probe the ChatGPT Codex backend with the Codex CLI's own token.
// Output: spike-out/codex-probe.json + spike-out/images/*.png. Never prints or stores tokens.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { codexAuth } from "./creds.js";

const BASE = "https://chatgpt.com/backend-api/codex";
const MODEL = "gpt-6.2-astra"; // Codex CLI default model seen in the fingerprint capture
const CLI_VERSION = "0.172.0";
const OUT_DIR = "spike-out";
const IMG_DIR = `${OUT_DIR}/images`;
const fixture = (name: string) =>
  `data:image/png;base64,${readFileSync(new URL(`./fixtures/${name}`, import.meta.url)).toString("base64")}`;
const RED_SQUARE = fixture("red-square.png");
const MASK = fixture("mask.png");
const PUBLIC_PNG = "https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png";

type Outcome = "ok" | "rejected" | "stream_error" | "network_error";
interface Result { case: string; status: number; outcome: Outcome; error?: string; imageSaved?: string; usage?: unknown; note?: string }
interface Parsed { completed?: any; error?: string; items: any[] }

const auth = codexAuth();
const sessionId = randomUUID();

function identityHeaders(): Record<string, string> {
  return {
    authorization: `Bearer ${auth.accessToken}`,
    "chatgpt-account-id": auth.accountId,
    originator: "codex_exec",
    "user-agent": `codex_exec/${CLI_VERSION} (Mac OS 27.0.0; arm64) dumb (codex_exec; ${CLI_VERSION})`,
    version: CLI_VERSION,
    "session-id": sessionId,
    "x-client-request-id": randomUUID(),
  };
}

function minimalHeaders(): Record<string, string> {
  return { authorization: `Bearer ${auth.accessToken}` };
}

function parseSse(text: string): Parsed {
  const parsed: Parsed = { items: [] };
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let ev: any;
    try { ev = JSON.parse(data); } catch { continue; }
    if (ev.type === "response.output_item.done") parsed.items.push(ev.item);
    if (ev.type === "response.completed") parsed.completed = ev.response;
    if (ev.type === "response.failed") parsed.error = JSON.stringify(ev.response?.error ?? ev).slice(0, 400);
    if (ev.type === "error") parsed.error = JSON.stringify(ev.error ?? ev).slice(0, 400);
  }
  return parsed;
}

function saveImage(name: string, b64: string): string {
  const path = `${IMG_DIR}/${name}.png`;
  writeFileSync(path, Buffer.from(b64, "base64"));
  return path;
}

const lastParsed: Record<string, Parsed> = {};

async function responses(name: string, body: Record<string, unknown>, headers = identityHeaders()): Promise<Result> {
  const full = { model: MODEL, instructions: "You are a helpful assistant.", store: false, stream: true, ...body };
  try {
    const res = await fetch(`${BASE}/responses`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(full),
      signal: AbortSignal.timeout(180_000),
    });
    const text = await res.text();
    if (res.status >= 400) return { case: name, status: res.status, outcome: "rejected", error: text.slice(0, 400) };
    const parsed = parseSse(text);
    lastParsed[name] = parsed;
    const image = parsed.items.find((i) => i?.type === "image_generation_call" && i.result);
    const result: Result = {
      case: name,
      status: res.status,
      outcome: parsed.error ? "stream_error" : parsed.completed ? "ok" : "stream_error",
      usage: parsed.completed?.usage,
      note: parsed.items.map((i) => i?.type).join(","),
    };
    if (parsed.error) result.error = parsed.error;
    if (!parsed.error && !parsed.completed) result.error = "stream ended without response.completed";
    if (image) result.imageSaved = saveImage(name, image.result);
    return result;
  } catch (err) {
    return { case: name, status: 0, outcome: "network_error", error: (err as Error).message };
  }
}

async function imagesEndpoint(name: string, path: string, body: Record<string, unknown>): Promise<Result> {
  try {
    const res = await fetch(`${BASE}/images/${path}`, {
      method: "POST",
      headers: { ...identityHeaders(), "content-type": "application/json", accept: "*/*" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(240_000),
    });
    const text = await res.text();
    if (res.status >= 400) return { case: name, status: res.status, outcome: "rejected", error: text.slice(0, 400) };
    const contentType = res.headers.get("content-type") ?? "";
    let b64: string | undefined;
    let usage: unknown;
    let shape: string;
    if (contentType.includes("event-stream")) {
      const parsed = parseSse(text);
      shape = `sse items=${parsed.items.map((i) => i?.type).join(",")}`;
      b64 = parsed.items.find((i) => i?.result)?.result;
    } else {
      const json = JSON.parse(text);
      shape = `json keys=${Object.keys(json).join(",")}; data[0] keys=${Object.keys(json.data?.[0] ?? {}).join(",")}`;
      b64 = json.data?.[0]?.b64_json;
      usage = json.usage;
    }
    return {
      case: name, status: res.status, outcome: b64 ? "ok" : "stream_error", usage,
      note: `content-type=${contentType}; ${shape}`,
      imageSaved: b64 ? saveImage(name, b64) : undefined,
      error: b64 ? undefined : "no image in response",
    };
  } catch (err) {
    return { case: name, status: 0, outcome: "network_error", error: (err as Error).message };
  }
}

const userText = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });
const weatherTool = {
  type: "function", name: "get_weather", description: "Get weather for a city",
  parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
};
const imageTool = (extra: Record<string, unknown> = {}) => ({ type: "image_generation", ...extra });

async function main(): Promise<void> {
  mkdirSync(IMG_DIR, { recursive: true });
  const results: Result[] = [];
  const run = async (p: Promise<Result>) => {
    const r = await p;
    results.push(r);
    console.log([r.case, r.status, r.outcome, r.imageSaved ? "IMG" : "", (r.error ?? r.note ?? "").slice(0, 140)].join(" | "));
    return r;
  };

  const base = await run(responses("base_identity", { input: [userText("Di hola")] }));
  if (base.outcome !== "ok") {
    writeFileSync(`${OUT_DIR}/codex-probe.json`, JSON.stringify(results, null, 2));
    throw new Error("base_identity failed: stop and check the token / fingerprint before probing further");
  }
  await run(responses("base_no_identity", { input: [userText("Di hola")] }, minimalHeaders()));
  await run(responses("instructions_empty", { instructions: "", input: [userText("Di hola")] }));
  await run(responses("instructions_short", { instructions: "Answer briefly.", input: [userText("Di hola")] }));
  await run(responses("param_temperature", { temperature: 0.2, input: [userText("Di hola")] }));
  await run(responses("param_top_p", { top_p: 0.5, input: [userText("Di hola")] }));
  await run(responses("param_max_output_tokens", { max_output_tokens: 50, input: [userText("Di hola")] }));
  await run(responses("param_parallel_tool_calls", {
    parallel_tool_calls: false, tools: [weatherTool], input: [userText("¿Qué tiempo hace en Madrid y en París?")],
  }));
  await run(responses("param_json_schema", {
    text: { format: { type: "json_schema", name: "saludo", strict: true, schema: {
      type: "object", properties: { saludo: { type: "string" } }, required: ["saludo"], additionalProperties: false,
    } } },
    input: [userText("Saluda")],
  }));
  const reasoning = await run(responses("param_reasoning", {
    reasoning: { effort: "high" }, include: ["reasoning.encrypted_content"],
    tools: [weatherTool], tool_choice: "required", input: [userText("¿Qué tiempo hace en Madrid?")],
  }));
  if (reasoning.outcome === "ok") {
    const items = lastParsed["param_reasoning"].items;
    const call = items.find((i) => i?.type === "function_call");
    const reasoningItems = items.filter((i) => i?.type === "reasoning");
    const hasEncrypted = reasoningItems.some((i) => typeof i.encrypted_content === "string");
    if (call) {
      const followUp = [
        userText("¿Qué tiempo hace en Madrid?"),
        ...reasoningItems,
        { type: "function_call", call_id: call.call_id, name: call.name, arguments: call.arguments },
        { type: "function_call_output", call_id: call.call_id, output: "22°C, soleado" },
      ];
      const r = await run(responses("reasoning_roundtrip", {
        reasoning: { effort: "high" }, include: ["reasoning.encrypted_content"], tools: [weatherTool], input: followUp,
      }));
      r.note = `${r.note ?? ""}; reasoning items=${reasoningItems.length}, encrypted_content=${hasEncrypted}`;
      const noReasoning = followUp.filter((i: any) => i?.type !== "reasoning");
      await run(responses("reasoning_roundtrip_without_items", {
        reasoning: { effort: "high" }, tools: [weatherTool], input: noReasoning,
      }));
    } else {
      results.push({ case: "reasoning_roundtrip", status: 0, outcome: "stream_error", error: "turn 1 produced no function_call" });
    }
  }
  await run(responses("tool_web_search", { tools: [{ type: "web_search" }], input: [userText("¿Qué día es hoy? Búscalo.")] }));
  const imageInput = (url: string) => ({ role: "user", content: [
    { type: "input_text", text: "Describe la imagen en una frase." }, { type: "input_image", image_url: url },
  ] });
  await run(responses("input_image_url", { input: [imageInput(PUBLIC_PNG)] }));
  await run(responses("input_image_data", { input: [imageInput(RED_SQUARE)] }));

  // Image generation through the Responses image_generation tool.
  await run(responses("imagegen_tool_generate", {
    tools: [imageTool()], tool_choice: { type: "image_generation" },
    input: [userText("Un cuadrado azul sobre fondo blanco")],
  }));
  await run(responses("imagegen_tool_params", {
    tools: [imageTool({ size: "1024x1024", quality: "low", background: "transparent", output_format: "png" })],
    tool_choice: { type: "image_generation" }, input: [userText("Un círculo verde")],
  }));
  await run(responses("imagegen_tool_edit", {
    tools: [imageTool()], tool_choice: { type: "image_generation" },
    input: [{ role: "user", content: [{ type: "input_text", text: "Haz verde el cuadrado" }, { type: "input_image", image_url: RED_SQUARE }] }],
  }));
  await run(responses("imagegen_tool_edit_mask", {
    tools: [imageTool({ input_image_mask: { image_url: MASK } })], tool_choice: { type: "image_generation" },
    input: [{ role: "user", content: [{ type: "input_text", text: "Haz verde el cuadrado" }, { type: "input_image", image_url: RED_SQUARE }] }],
  }));
  await run(responses("imagegen_in_chat", {
    tools: [imageTool()], input: [userText("Explica en una frase qué es un cuadrado y dibuja uno")],
  }));

  // Image generation through the dedicated endpoint Codex CLI 0.172 actually uses.
  await run(imagesEndpoint("images_endpoint_generate", "generations", {
    prompt: "Un cuadrado azul sobre fondo blanco", model: "gpt-image-2", size: "1024x1024", quality: "low", background: "opaque",
  }));
  await run(imagesEndpoint("images_endpoint_params", "generations", {
    prompt: "Un círculo verde", model: "gpt-image-2", size: "1024x1536", quality: "low", background: "transparent", output_format: "webp", n: 2,
  }));
  await run(imagesEndpoint("images_endpoint_edit_json", "edits", {
    prompt: "Haz verde el cuadrado", model: "gpt-image-2", images: [{ image_url: RED_SQUARE }], size: "1024x1024", quality: "low",
  }));
  await run(imagesEndpoint("images_endpoint_edit_mask_json", "edits", {
    prompt: "Haz verde el cuadrado", model: "gpt-image-2", images: [{ image_url: RED_SQUARE }], mask: { image_url: MASK }, size: "1024x1024", quality: "low",
  }));

  writeFileSync(`${OUT_DIR}/codex-probe.json`, JSON.stringify(results, null, 2));
  console.log(`\n${results.length} cases → ${OUT_DIR}/codex-probe.json`);
}

main().catch((err) => {
  console.error(`ABORT: ${(err as Error).message}`);
  process.exit(1);
});
