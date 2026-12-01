/**
 * node:sqlite is importable without --experimental-sqlite from Node 22.13
 * and 23.4. Older 22.x/23.x builds throw ERR_UNKNOWN_BUILTIN_MODULE on import.
 */
export const MIN_NODE_DESCRIPTION = ">=22.13.0 <23 || >=23.4.0";

export function supportsUnflaggedSqlite(version: string): boolean {
  const [major = 0, minor = 0] = version.replace(/^v/, "").split(".").map(Number);
  if (major > 23) return true;
  if (major === 23) return minor >= 4;
  if (major === 22) return minor >= 13;
  return false;
}
