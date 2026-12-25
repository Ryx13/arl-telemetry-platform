import type Database from 'better-sqlite3';
import type { ServiceTopology } from '@arl/shared';

/**
 * The retained `$topology` document is the contract that drives ingestion,
 * rendering and control validation. Persisting it means the dashboard still
 * renders a service correctly after a restart, before the broker re-delivers
 * the retained message.
 */
export class TopologyStore {
  private readonly upsertStatement: Database.Statement;
  private readonly allStatement: Database.Statement;

  constructor(db: Database.Database) {
    this.upsertStatement = db.prepare(
      `INSERT INTO topology (service, ts, payload) VALUES (@service, @ts, @payload)
       ON CONFLICT (service) DO UPDATE SET ts = excluded.ts, payload = excluded.payload`,
    );
    this.allStatement = db.prepare(`SELECT service, payload FROM topology`);
  }

  save(service: string, ts: number, payload: ServiceTopology): void {
    this.upsertStatement.run({ service, ts, payload: JSON.stringify(payload) });
  }

  all(): Map<string, ServiceTopology> {
    const rows = this.allStatement.all() as { service: string; payload: string }[];
    const map = new Map<string, ServiceTopology>();
    for (const row of rows) {
      try {
        map.set(row.service, JSON.parse(row.payload) as ServiceTopology);
      } catch {
        /* ignore a corrupt row rather than failing startup */
      }
    }
    return map;
  }
}
