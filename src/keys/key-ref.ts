import type { ApiKeyRow } from "../storage/keys-repo.js";

export type KeyRefResult =
  | { kind: "found"; key: ApiKeyRow }
  | { kind: "ambiguous"; matches: ApiKeyRow[] }
  | { kind: "missing" };

/**
 * Resolve what a user typed on the CLI to one key: full id, unique id
 * prefix, or unique name. Never guesses between several candidates.
 */
export function findKeyByRef(rows: ApiKeyRow[], ref: string): KeyRefResult {
  const wanted = ref.trim();
  if (!wanted) return { kind: "missing" };

  const exact = rows.find(r => r.id === wanted);
  if (exact) return { kind: "found", key: exact };

  for (const candidates of [rows.filter(r => r.name === wanted), rows.filter(r => r.id.startsWith(wanted))]) {
    if (candidates.length === 1) return { kind: "found", key: candidates[0] };
    if (candidates.length > 1) return { kind: "ambiguous", matches: candidates };
  }
  return { kind: "missing" };
}
