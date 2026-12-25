import type Database from 'better-sqlite3';
import type { AckState, CommandRecord, CommandResult } from '@arl/shared';

interface CommandRow {
  command_id: string;
  service: string;
  entity: string;
  control: string;
  value: string | null;
  researcher: string;
  researcher_name: string | null;
  note: string | null;
  sent_ts: number;
  state: string;
  progress: number | null;
  reason: string | null;
  detail: string | null;
  ack_ts: number | null;
}

function toRecord(row: CommandRow): CommandRecord {
  return {
    commandId: row.command_id,
    service: row.service,
    entity: row.entity,
    control: row.control,
    value: row.value === null ? null : (JSON.parse(row.value) as unknown),
    researcher: row.researcher,
    researcherName: row.researcher_name,
    note: row.note,
    state: row.state as CommandRecord['state'],
    progress: row.progress,
    reason: row.reason,
    detail: row.detail,
    message: row.detail ?? row.reason ?? row.state,
    sentTs: row.sent_ts,
    ackTs: row.ack_ts,
  };
}

/** Every control command and the acknowledgement trail (auditable control). */
export class CommandStore {
  private readonly insertStatement: Database.Statement;
  private readonly updateStatement: Database.Statement;
  private readonly getStatement: Database.Statement;
  private readonly recentStatement: Database.Statement;

  constructor(private readonly db: Database.Database) {
    this.insertStatement = db.prepare(
      `INSERT INTO commands (command_id, service, entity, control, value, researcher, researcher_name,
                             note, sent_ts, state, progress, reason, detail, ack_ts)
       VALUES (@commandId, @service, @entity, @control, @value, @researcher, @researcherName,
               @note, @sentTs, @state, @progress, @reason, @detail, @ackTs)`,
    );
    this.updateStatement = db.prepare(
      `UPDATE commands SET state = @state, progress = @progress, reason = @reason,
                           detail = @detail, ack_ts = @ackTs
       WHERE command_id = @commandId`,
    );
    this.getStatement = db.prepare(`SELECT * FROM commands WHERE command_id = ?`);
    this.recentStatement = db.prepare(
      `SELECT * FROM commands WHERE (@service IS NULL OR service = @service)
       ORDER BY sent_ts DESC LIMIT @limit`,
    );
  }

  insert(record: {
    commandId: string;
    service: string;
    entity: string;
    control: string;
    value: unknown;
    researcher: string;
    researcherName: string | null;
    note: string | null;
    sentTs: number;
    state: CommandResult['state'];
  }): void {
    this.insertStatement.run({
      ...record,
      value: JSON.stringify(record.value ?? null),
      progress: null,
      reason: null,
      detail: null,
      ackTs: null,
    });
  }

  update(result: CommandResult): void {
    this.updateStatement.run({
      commandId: result.commandId,
      state: result.state as AckState,
      progress: result.progress,
      reason: result.reason,
      detail: result.detail,
      ackTs: result.ackTs,
    });
  }

  get(commandId: string): CommandRecord | null {
    const row = this.getStatement.get(commandId) as CommandRow | undefined;
    return row ? toRecord(row) : null;
  }

  recent(params: { service?: string; limit?: number } = {}): CommandRecord[] {
    const rows = this.recentStatement.all({
      service: params.service ?? null,
      limit: Math.min(params.limit ?? 25, 200),
    }) as CommandRow[];
    return rows.map(toRecord);
  }
}
