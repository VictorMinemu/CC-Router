import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "fs";
import { dirname } from "path";
import { MIGRATIONS } from "./migrations.js";

export function openDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
  } catch (e) {
    // Release the handle: on Windows an open handle keeps the file locked.
    db.close();
    throw e;
  }
  return db;
}

function ensureMigrationTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    )
  `);
}

export function currentSchemaVersion(db: DatabaseSync): number {
  ensureMigrationTable(db);
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as {
    v: number | null;
  };
  return row?.v ?? 0;
}

export function runMigrations(db: DatabaseSync): number {
  // Hold the write lock before reading the version so two processes can't apply the same migration.
  db.exec("BEGIN IMMEDIATE");
  try {
    const from = currentSchemaVersion(db);
    const pending = MIGRATIONS.filter(migration => migration.version > from).sort((a, b) => a.version - b.version);
    const record = db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)");
    for (const migration of pending) {
      try {
        db.exec(migration.sql);
        record.run(migration.version, migration.name, Date.now());
      } catch (error) {
        throw new Error(`Migration ${migration.version} (${migration.name}) failed: ${(error as Error).message}`);
      }
    }
    db.exec("COMMIT");
    return pending.length;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function closeDatabase(db: DatabaseSync): void {
  db.close();
}

/**
 * Count API keys through a separate read-only connection. Used when the
 * keys subsystem failed to start, to decide whether the proxy must fail
 * closed. Returns null when the file cannot be read as a database at all.
 */
export function probeKeyCount(path: string): number | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'api_keys'").get();
    if (!table) return 0;
    const row = db.prepare("SELECT COUNT(*) AS n FROM api_keys").get() as { n: number };
    return Number(row.n);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}
