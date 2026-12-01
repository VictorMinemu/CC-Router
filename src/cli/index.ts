#!/usr/bin/env node
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === "string" ? warning : warning.message;
  if (text.includes("SQLite is an experimental feature")) return;
  return (emitWarning as (...args: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;
const { MIN_NODE_DESCRIPTION, supportsUnflaggedSqlite } = await import("../utils/node-version.js");
if (!supportsUnflaggedSqlite(process.versions.node)) {
  console.error(`CC-Router requires Node ${MIN_NODE_DESCRIPTION} (found ${process.versions.node}).`);
  console.error("Key quotas and the admin panel rely on the built-in node:sqlite module.");
  process.exit(1);
}
await import("./main.js");
