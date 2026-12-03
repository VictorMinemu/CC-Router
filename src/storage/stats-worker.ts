import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { queryUsageStats } from "./stats-repo.js";

const port = parentPort;
if (port) {
  const db = new DatabaseSync(workerData as string, { readOnly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  port.on("message", ({ id, since, until }: { id: number; since: number; until: number }) => {
    try {
      db.exec("BEGIN");
      try {
        const report = queryUsageStats(db, { since, until });
        db.exec("COMMIT");
        port.postMessage({ id, report });
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } catch {
      port.postMessage({ id, report: null });
    }
  });
}
