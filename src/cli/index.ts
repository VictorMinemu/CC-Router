#!/usr/bin/env node
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === "string" ? warning : warning.message;
  if (text.includes("SQLite is an experimental feature")) return;
  return (emitWarning as (...args: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;
const [major, minor] = process.versions.node.split(".").map(Number);
if (major! < 22 || (major === 22 && minor! < 5)) {
  console.error(`CC-Router requires Node >= 22.5 (found ${process.versions.node}).`);
  console.error("Key quotas and the admin panel rely on the built-in node:sqlite module.");
  process.exit(1);
}
await import("./main.js");
