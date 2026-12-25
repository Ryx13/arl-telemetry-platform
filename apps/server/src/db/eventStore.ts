import type Database from 'better-sqlite3';
import type { ServiceEvent } from '@arl/shared';

export interface EventRow {
  service: string;
  kind: string;
  entity: string;
  ts: number;
  seq: number | null;
  payload: Record<string, unknown>;
}

interface RawEvent {
  service: string;
  kind: string;
  entity: string;
  ts: number;
  seq: number | null;
  payload: string;
}

function toEvent(row: RawEvent): ServiceEvent {
  return {
    service: row.service,
    kind: row.kind,
    entity: row.entity,
    ts: row.ts,
    seq: row.seq,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
  };
}

/** One-off service events (scan lifecycle, lightning, refuel, alerts). */
export class EventStore {
  private readonly insertStatement: Database.Statement;
  private readonly recentStatement: Database.Statement;
  private readonly betweenStatement: Database.Statement;
  private readonly recentAllStatement: Database.Statement;

  constructor(private readonly db: Database.Database) {
    this.insertStatement = db.prepare(
      `INSERT INTO events (service, kind, entity, ts, seq, payload)
       VALUES (@service, @kind, @entity, @ts, @seq, @payload)`,
    );
    this.recentStatement = db.prepare(
      `SELECT service, kind, entity, ts, seq, payload FROM events
       WHERE service = @service AND (@kind IS NULL OR kind = @kind) AND ts <= @atTs
       ORDER BY ts DESC LIMIT @limit`,
    );
    this.betweenStatement = db.prepare(
      `SELECT service, kind, entity, ts, seq, payload FROM events
       WHERE ts >= @fromTs AND ts < @toTs AND (@service IS NULL OR service = @service)
       ORDER BY ts ASC LIMIT @limit`,
    );
    this.recentAllStatement = db.prepare(
      `SELECT service, kind, entity, ts, seq, payload FROM events
       ORDER BY id DESC LIMIT @limit`,
    );
  }

  insert(event: EventRow): void {
    this.insertStatement.run({
      service: event.service,
      kind: event.kind,
      entity: event.entity,
      ts: event.ts,
      seq: event.seq,
      payload: JSON.stringify(event.payload),
    });
  }

  recent(params: { service: string; kind?: string; atTs?: number; limit?: number }): ServiceEvent[] {
    const rows = this.recentStatement.all({
      service: params.service,
      kind: params.kind ?? null,
      atTs: params.atTs ?? Number.MAX_SAFE_INTEGER,
      limit: Math.min(params.limit ?? 50, 500),
    }) as RawEvent[];
    return rows.map(toEvent);
  }

  between(params: {
    fromTs: number;
    toTs: number;
    service?: string;
    limit?: number;
  }): ServiceEvent[] {
    const rows = this.betweenStatement.all({
      fromTs: params.fromTs,
      toTs: params.toTs,
      service: params.service ?? null,
      limit: Math.min(params.limit ?? 500, 2000),
    }) as RawEvent[];
    return rows.map(toEvent);
  }

  latest(limit = 20): ServiceEvent[] {
    const rows = this.recentAllStatement.all({ limit: Math.min(limit, 200) }) as RawEvent[];
    return rows.map(toEvent);
  }
}
