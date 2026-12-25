import type Database from 'better-sqlite3';
import type { StateChange } from '@arl/shared';

export interface StateRecord {
  service: string;
  entity: string;
  item: string;
  ts: number;
  value: unknown;
}

/**
 * Retained state: the newest value for the live dashboard, plus an append-only
 * history so replay can answer "what was `scan_state` at 14:32?".
 */
export class StateStore {
  private readonly upsertStatement: Database.Statement;
  private readonly historyStatement: Database.Statement;
  private readonly allForService: Database.Statement;
  private readonly atTimeStatement: Database.Statement;

  constructor(private readonly db: Database.Database) {
    this.upsertStatement = db.prepare(
      `INSERT INTO states (service, entity, item, ts, value)
       VALUES (@service, @entity, @item, @ts, @value)
       ON CONFLICT (service, entity, item)
       DO UPDATE SET ts = excluded.ts, value = excluded.value`,
    );
    this.historyStatement = db.prepare(
      `INSERT INTO state_history (service, entity, item, ts, value)
       VALUES (@service, @entity, @item, @ts, @value)`,
    );
    this.allForService = db.prepare(
      `SELECT service, entity, item, ts, value FROM states WHERE service = ?`,
    );
    this.atTimeStatement = db.prepare(
      `SELECT service, entity, item, ts, value FROM (
         SELECT service, entity, item, ts, value,
                ROW_NUMBER() OVER (PARTITION BY entity, item ORDER BY ts DESC) AS rn
         FROM state_history WHERE service = @service AND ts <= @atTs
       ) WHERE rn = 1`,
    );
  }

  upsert(change: StateChange): void {
    const value = JSON.stringify(change.value ?? null);
    this.upsertStatement.run({
      service: change.service,
      entity: change.entity,
      item: change.item,
      ts: change.ts,
      value,
    });
    this.historyStatement.run({
      service: change.service,
      entity: change.entity,
      item: change.item,
      ts: change.ts,
      value,
    });
  }

  forService(service: string): StateRecord[] {
    const rows = this.allForService.all(service) as {
      service: string;
      entity: string;
      item: string;
      ts: number;
      value: string;
    }[];
    return rows.map((row) => ({ ...row, value: safeParse(row.value) }));
  }

  atTime(service: string, atTs: number): StateRecord[] {
    const rows = this.atTimeStatement.all({ service, atTs }) as {
      service: string;
      entity: string;
      item: string;
      ts: number;
      value: string;
    }[];
    return rows.map((row) => ({ ...row, value: safeParse(row.value) }));
  }
}

function safeParse(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
