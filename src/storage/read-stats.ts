import { Worker } from "node:worker_threads";
import type { UsageStatsReport } from "./stats-repo.js";

export function createStatsReader(dbPath: string): (since: number, until: number) => Promise<UsageStatsReport | null> {
  const sourceMode = import.meta.url.endsWith(".ts");
  const entry = new URL(sourceMode ? "./stats-worker.ts" : "./stats-worker.js", import.meta.url);
  // A worker running from source needs its own tsx loader for .js aliases.
  const workerUrl = sourceMode
    ? new URL("data:text/javascript," + encodeURIComponent(
      `import { tsImport } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))};
      await tsImport(${JSON.stringify(entry.href)}, ${JSON.stringify(import.meta.url)});`,
    ))
    : entry;
  const worker = new Worker(workerUrl, { workerData: dbPath });
  const pending = new Map<number, (report: UsageStatsReport | null) => void>();
  let sequence = 0;
  let available = true;
  const close = () => {
    available = false;
    for (const resolve of pending.values()) resolve(null);
    pending.clear();
  };
  worker.on("message", ({ id, report }: { id: number; report: UsageStatsReport | null }) => {
    const resolve = pending.get(id);
    pending.delete(id);
    resolve?.(report);
  });
  worker.on("error", close);
  worker.on("exit", close);
  worker.unref();

  return (since, until) => {
    if (!available || pending.size >= 4) return Promise.resolve(null);
    return new Promise(resolve => {
      const id = ++sequence;
      pending.set(id, resolve);
      worker.postMessage({ id, since, until });
    });
  };
}
