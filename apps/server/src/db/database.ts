import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createLogger } from '../logger';

const log = createLogger('db');

/**
 * SQLite is the time-series store. WAL keeps the HTTP/WebSocket readers from
 * blocking the ingest writer, which matters because the RTA alone publishes
 * ~90 messages/s while scanning.
 *
 * The schema is split into:
 *   samples      raw telemetry, written in batches
 *   states       newest value of every retained state item (live view)
 *   state_history every state transition (needed to replay state at time t)
 *   events       one-off events, including alerts
 *   alerts       platform-side alert lifecycle (ack/resolve + audit)
 *   commands     every control command and its acknowledgement
 *   scan_images  derived RTA scan reconstruction, updated incrementally
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS samples (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  service     TEXT    NOT NULL,
  entity      TEXT    NOT NULL,
  stream      TEXT    NOT NULL,
  ts          INTEGER NOT NULL,
  seq         INTEGER,
  data        TEXT    NOT NULL,
  backfill    INTEGER NOT NULL DEFAULT 0,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_samples_lookup ON samples (service, entity, stream, ts DESC);
CREATE INDEX IF NOT EXISTS idx_samples_ts ON samples (service, ts DESC);

CREATE TABLE IF NOT EXISTS states (
  service TEXT NOT NULL,
  entity  TEXT NOT NULL,
  item    TEXT NOT NULL,
  ts      INTEGER NOT NULL,
  value   TEXT,
  PRIMARY KEY (service, entity, item)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS state_history (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  service TEXT NOT NULL,
  entity  TEXT NOT NULL,
  item    TEXT NOT NULL,
  ts      INTEGER NOT NULL,
  value   TEXT
);
CREATE INDEX IF NOT EXISTS idx_state_history_lookup ON state_history (service, entity, item, ts DESC);

CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  service TEXT    NOT NULL,
  kind    TEXT    NOT NULL,
  entity  TEXT    NOT NULL,
  ts      INTEGER NOT NULL,
  seq     INTEGER,
  payload TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events (service, ts DESC);
CREATE INDEX IF NOT EXISTS idx_events_kind ON events (service, kind, ts DESC);

CREATE TABLE IF NOT EXISTS topology (
  service  TEXT PRIMARY KEY,
  ts       INTEGER NOT NULL,
  payload  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alerts (
  key           TEXT PRIMARY KEY,
  alert_id      TEXT NOT NULL,
  service       TEXT NOT NULL,
  entity        TEXT NOT NULL,
  type          TEXT NOT NULL,
  severity      TEXT NOT NULL,
  condition     TEXT NOT NULL,
  handling      TEXT NOT NULL,
  message       TEXT NOT NULL,
  cause         TEXT NOT NULL,
  value         REAL,
  "limit"       REAL,
  unit          TEXT,
  metadata      TEXT,
  raised_ts     INTEGER NOT NULL,
  cleared_ts    INTEGER,
  updated_ts    INTEGER,
  ack_ts        INTEGER,
  ack_by        TEXT,
  ack_name      TEXT,
  ack_note      TEXT,
  resolved_ts   INTEGER,
  resolved_by   TEXT,
  resolved_name TEXT,
  resolve_note  TEXT
);
CREATE INDEX IF NOT EXISTS idx_alerts_open ON alerts (handling, condition, raised_ts DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_service ON alerts (service, raised_ts DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_raised ON alerts (raised_ts DESC);

CREATE TABLE IF NOT EXISTS alert_audit (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  key      TEXT NOT NULL,
  ts       INTEGER NOT NULL,
  action   TEXT NOT NULL,
  actor    TEXT,
  actor_name TEXT,
  note     TEXT,
  detail   TEXT
);
CREATE INDEX IF NOT EXISTS idx_alert_audit_key ON alert_audit (key, ts);

CREATE TABLE IF NOT EXISTS commands (
  command_id      TEXT PRIMARY KEY,
  service         TEXT NOT NULL,
  entity          TEXT NOT NULL,
  control         TEXT NOT NULL,
  value           TEXT,
  researcher      TEXT NOT NULL,
  researcher_name TEXT,
  note            TEXT,
  sent_ts         INTEGER NOT NULL,
  state           TEXT NOT NULL,
  progress        REAL,
  reason          TEXT,
  detail          TEXT,
  ack_ts          INTEGER
);
CREATE INDEX IF NOT EXISTS idx_commands_sent ON commands (sent_ts DESC);

CREATE TABLE IF NOT EXISTS scan_images (
  service    TEXT NOT NULL,
  scan_id    TEXT NOT NULL,
  subarray   TEXT NOT NULL,
  grid       INTEGER NOT NULL,
  fov_rad    REAL NOT NULL,
  band_hz    REAL,
  samples    INTEGER NOT NULL DEFAULT 0,
  pixels     BLOB,
  updated_ts INTEGER NOT NULL,
  PRIMARY KEY (service, scan_id)
);

CREATE TABLE IF NOT EXISTS ingest_stats (
  bucket_ts     INTEGER PRIMARY KEY,
  received      INTEGER NOT NULL DEFAULT 0,
  written       INTEGER NOT NULL DEFAULT 0,
  dropped       INTEGER NOT NULL DEFAULT 0,
  parse_errors  INTEGER NOT NULL DEFAULT 0,
  sequence_gaps INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export interface OpenOptions {
  file: string;
  /** `:memory:` for tests. */
  memory?: boolean;
}

export interface Db {
  handle: Database.Database;
  file: string;
  close(): void;
  prune(retentionHours: number): number;
}

export function openDatabase(options: OpenOptions): Db {
  const file = options.memory ? ':memory:' : options.file;
  if (!options.memory) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  const handle = new Database(file);
  handle.pragma('journal_mode = WAL');
  // NORMAL trades a crash-window of the last transaction for a large write
  // speed-up; telemetry is re-sendable and the alternative (FULL) cannot keep
  // up with a 90 msg/s scan stream.
  handle.pragma('synchronous = NORMAL');
  handle.pragma('busy_timeout = 5000');
  handle.pragma('foreign_keys = ON');
  handle.pragma('temp_store = MEMORY');
  handle.exec(SCHEMA);

  log.info('database ready', { file, wal: handle.pragma('journal_mode', { simple: true }) });

  const pruneStatement = handle.prepare(`DELETE FROM samples WHERE ts < ?`);
  const pruneEvents = handle.prepare(`DELETE FROM events WHERE ts < ?`);
  const pruneStateHistory = handle.prepare(`DELETE FROM state_history WHERE ts < ?`);

  return {
    handle,
    file,
    close: () => handle.close(),
    prune: (retentionHours: number) => {
      const cutoff = Date.now() - retentionHours * 3_600_000;
      const removed =
        pruneStatement.run(cutoff).changes +
        pruneEvents.run(cutoff).changes +
        pruneStateHistory.run(cutoff).changes;
      if (removed > 0) log.debug('pruned old rows', { removed, cutoff });
      return removed;
    },
  };
}
