export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/** Ordered, append-only. Never edit an applied migration — add a new one. */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "keys_and_usage",
    sql: `
      CREATE TABLE api_keys (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        owner         TEXT NOT NULL DEFAULT '',
        key_hash      TEXT NOT NULL UNIQUE,
        key_prefix    TEXT NOT NULL,
        key_last4     TEXT NOT NULL,
        enabled       INTEGER NOT NULL DEFAULT 1,
        created_at    INTEGER NOT NULL,
        last_used_at  INTEGER,
        expires_at    INTEGER,
        revoked_at    INTEGER,
        limit_5h      INTEGER,
        limit_7d      INTEGER,
        limit_month   INTEGER
      );
      CREATE INDEX idx_api_keys_hash ON api_keys(key_hash);

      CREATE TABLE usage_events (
        id                     INTEGER PRIMARY KEY AUTOINCREMENT,
        ts                     INTEGER NOT NULL,
        key_id                 TEXT,
        account_id             TEXT NOT NULL DEFAULT '',
        model                  TEXT NOT NULL DEFAULT '',
        input_tokens           INTEGER NOT NULL DEFAULT 0,
        output_tokens          INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens      INTEGER NOT NULL DEFAULT 0,
        cache_creation_tokens  INTEGER NOT NULL DEFAULT 0,
        status_code            INTEGER NOT NULL DEFAULT 0,
        duration_ms            INTEGER NOT NULL DEFAULT 0,
        path                   TEXT NOT NULL DEFAULT '',
        source                 TEXT NOT NULL DEFAULT '',
        error                  TEXT
      );
      CREATE INDEX idx_usage_events_ts ON usage_events(ts);
      CREATE INDEX idx_usage_events_key_ts ON usage_events(key_id, ts);

      CREATE TABLE usage_hourly (
        hour_start   INTEGER NOT NULL,
        key_id       TEXT NOT NULL DEFAULT '',
        account_id   TEXT NOT NULL DEFAULT '',
        model        TEXT NOT NULL DEFAULT '',
        tokens       INTEGER NOT NULL DEFAULT 0,
        requests     INTEGER NOT NULL DEFAULT 0,
        errors       INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (hour_start, key_id, account_id, model)
      );
      CREATE INDEX idx_usage_hourly_key ON usage_hourly(key_id, hour_start);
    `,
  },
  {
    version: 2,
    name: "completed_request_duration",
    sql: "ALTER TABLE usage_events ADD COLUMN completed_duration_ms INTEGER",
  },
];
