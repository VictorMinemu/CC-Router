// Throwaway follow-up: isolate n, size and output_format on the Codex images endpoint.
import { randomUUID } from "node:crypto";
import { codexAuth } from "./creds.js";
const auth = codexAuth();
async function gen(body: Record<string, unknown>) {
  const res = await fetch("https://chatgpt.com/backend-api/codex/images/generations", {
    method: "POST",
    headers: {
      authorization: `Bearer ${auth.accessToken}`, "chatgpt-account-id": auth.accountId, originator: "codex_exec",
      "user-agent": "codex_exec/0.172.0 (Mac OS 27.0.0; arm64) dumb (codex_exec; 0.172.0)", version: "0.172.0",
      "session-id": randomUUID(), "content-type": "application/json",
    },
    body: JSON.stringify({ model: "gpt-image-2", quality: "low", ...body }),
    signal: AbortSignal.timeout(240_000),
  });
  const json: any = await res.json();
  const first = json.data?.[0]?.b64_json ? Buffer.from(json.data[0].b64_json, "base64") : undefined;
  const magic = first ? first.subarray(0, 4).toString("hex") : "none";
  const w = first && magic === "89504e47" ? first.readUInt32BE(16) : "?";
  const h = first && magic === "89504e47" ? first.readUInt32BE(20) : "?";
  console.log(JSON.stringify({ req: body, status: res.status, images: json.data?.length ?? 0, magic, w, h,
    echoed: { size: json.size, output_format: json.output_format }, err: json.detail ?? json.error }));
}
await gen({ prompt: "Una torre alta y estrecha", size: "1024x1536", n: 2 });
await gen({ prompt: "Un triángulo amarillo", size: "1024x1024", output_format: "webp" });
