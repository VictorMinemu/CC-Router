import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  closeDatabase,
  currentSchemaVersion,
  openDatabase,
  runMigrations,
} from "../storage/db.js";
import { MIGRATIONS } from "../storage/migrations.js";

const dirs: string[] = [];

function tmpDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "ccr-db-"));
  dirs.push(dir);
  return join(dir, "router.db");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("openDatabase", () => {
  it("creates the file and enables WAL", () => {
    const db = openDatabase(tmpDb());
    const row = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    expect(row.journal_mode).toBe("wal");
    closeDatabase(db);
  });
});

describe("runMigrations", () => {
  it("applies every migration on a fresh database", () => {
    const db = openDatabase(tmpDb());
    const applied = runMigrations(db);
    expect(applied).toBe(MIGRATIONS.length);
    expect(currentSchemaVersion(db)).toBe(MIGRATIONS.length);
    closeDatabase(db);
  });

  it("is idempotent — a second run applies nothing", () => {
    const path = tmpDb();
    const first = openDatabase(path);
    runMigrations(first);
    closeDatabase(first);

    const second = openDatabase(path);
    expect(runMigrations(second)).toBe(0);
    expect(currentSchemaVersion(second)).toBe(MIGRATIONS.length);
    closeDatabase(second);
  });

  it("creates every expected table", () => {
    const db = openDatabase(tmpDb());
    runMigrations(db);
    const names = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((row) => row.name);
    for (const table of ["schema_migrations", "api_keys", "usage_events", "usage_hourly"]) {
      expect(names).toContain(table);
    }
    closeDatabase(db);
  });

  it("reports the version as 0 before migrating", () => {
    const db = openDatabase(tmpDb());
    expect(currentSchemaVersion(db)).toBe(0);
    closeDatabase(db);
  });
});
