import type { DatabaseSync } from "node:sqlite";
import { closeDatabase, openDatabase, runMigrations } from "../storage/db.js";
import { KeysRepo } from "../storage/keys-repo.js";
import { UsageRepo } from "../storage/usage-repo.js";
import { KeyRegistry } from "./registry.js";
import { UsageWriter } from "./usage-writer.js";
import { HOUR_MS, RETENTION_HOURS } from "./windows.js";

/** How often the running proxy picks up keys created, revoked or re-limited by the CLI. */
export const DEFAULT_RELOAD_INTERVAL_MS = 5_000;

export interface BootstrapOptions {
  dbPath: string;
  legacySecret?: string;
  now?: () => number;
  onError?: (e: Error) => void;
  flushIntervalMs?: number;
  reloadIntervalMs?: number;
}

export interface KeysSubsystem {
  registry: KeyRegistry | null;
  writer: UsageWriter | null;
  keysRepo: KeysRepo | null;
  usageRepo: UsageRepo | null;
  degraded: boolean;
  degradedReason?: string;
  shutdown(): void;
}

function degrade(reason: string, onError?: (e: Error) => void): KeysSubsystem {
  onError?.(new Error(reason));
  return { registry: null, writer: null, keysRepo: null, usageRepo: null, degraded: true, degradedReason: reason, shutdown() {} };
}

export function createKeysSubsystem(opts: BootstrapOptions): KeysSubsystem {
  const now = opts.now ?? Date.now;
  let db: DatabaseSync | undefined;
  try {
    db = openDatabase(opts.dbPath);
    runMigrations(db);
  } catch (e) {
    // Release the handle: on Windows an open handle keeps the file locked.
    try { db?.close(); } catch { /* already closed */ }
    return degrade(`keys storage unavailable: ${(e as Error).message}`, opts.onError);
  }

  try {
    const keysRepo = new KeysRepo(db);
    const usageRepo = new UsageRepo(db);
    const retention = RETENTION_HOURS * HOUR_MS;
    usageRepo.pruneBefore(now() - retention);

    const registry = new KeyRegistry({ repo: keysRepo, legacySecret: opts.legacySecret });
    registry.reload();
    registry.seed(usageRepo.bucketsSince(now() - retention));

    const writer = new UsageWriter(usageRepo, { flushIntervalMs: opts.flushIntervalMs, onError: opts.onError });
    writer.start();

    // The CLI writes keys from another process; reload so revocations and new
    // limits apply without restarting the proxy. A failed reload keeps the
    // previous snapshot rather than dropping every key.
    const reloadTimer = setInterval(() => {
      try {
        registry.reload();
      } catch (e) {
        opts.onError?.(new Error(`key reload failed: ${(e as Error).message}`));
      }
    }, opts.reloadIntervalMs ?? DEFAULT_RELOAD_INTERVAL_MS);
    reloadTimer.unref?.();

    return {
      registry, writer, keysRepo, usageRepo, degraded: false,
      shutdown() {
        clearInterval(reloadTimer);
        writer.stop();
        writer.flush();
        closeDatabase(db);
      },
    };
  } catch (e) {
    try { closeDatabase(db); } catch { /* already failing */ }
    return degrade(`keys subsystem failed to start: ${(e as Error).message}`, opts.onError);
  }
}
