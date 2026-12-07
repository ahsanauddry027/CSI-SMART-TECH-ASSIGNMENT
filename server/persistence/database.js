import { DatabaseSync } from 'node:sqlite';

// One row per junction holds its whole state as JSON, so one UPDATE commits a whole decision.
// The audit log is append-only: triggers reject UPDATE and DELETE.
const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 3000;

  CREATE TABLE IF NOT EXISTS junctions (
    id    TEXT PRIMARY KEY,
    state TEXT NOT NULL
  );

  -- Telemetry event IDs already processed, with their normalized payload, for idempotency.
  CREATE TABLE IF NOT EXISTS telemetry_receipts (
    event_id TEXT PRIMARY KEY,
    payload  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id        INTEGER PRIMARY KEY,
    junction  TEXT NOT NULL REFERENCES junctions(id),
    at        INTEGER NOT NULL,
    type      TEXT NOT NULL,
    direction TEXT,
    mode      TEXT NOT NULL,
    details   TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS audit_log_by_junction ON audit_log(junction, id);
  CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;

  -- Simulated delayed acknowledgments. Durable, so a restart cannot lose or replay them early.
  CREATE TABLE IF NOT EXISTS scheduled_controller_replies (
    id       INTEGER PRIMARY KEY,
    junction TEXT NOT NULL REFERENCES junctions(id),
    due      INTEGER NOT NULL,
    reply    TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS scheduled_replies_by_due ON scheduled_controller_replies(junction, due);
`;

export function openDatabase(filename) {
  const database = new DatabaseSync(filename);
  database.exec(SCHEMA);
  return database;
}
