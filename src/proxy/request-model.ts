/** Model named in a parsed request body, or "-" when the body has none (used for the request log). */
export function requestedModelName(body: unknown): string {
  const model = (body as { model?: unknown } | null | undefined)?.model;
  return typeof model === "string" && model.trim() ? model.trim() : "-";
}
