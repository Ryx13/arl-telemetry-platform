import type Database from 'better-sqlite3';
import type {
  AlertActor,
  AlertAuditEntry,
  AlertHandling,
  AlertSeverity,
  AlertSummary,
  PlatformAlert,
} from '@arl/shared';

export interface AlertRaiseInput {
  service: string;
  alertId: string;
  entity: string;
  type: string;
  severity: AlertSeverity;
  message: string;
  cause: string;
  value?: number | null;
  limit?: number | null;
  unit?: string | null;
  metadata?: Record<string, unknown> | null;
  ts: number;
}

export interface AlertListOptions {
  service?: string;
  /** Include alerts whose condition has cleared but which nobody resolved. */
  includeCleared?: boolean;
  handling?: AlertHandling;
  limit?: number;
  /** Only alerts raised at or before this time (replay). */
  atTs?: number;
}

interface AlertRow {
  key: string;
  alert_id: string;
  service: string;
  entity: string;
  type: string;
  severity: string;
  condition: string;
  handling: string;
  message: string;
  cause: string;
  value: number | null;
  limit: number | null;
  unit: string | null;
  metadata: string | null;
  raised_ts: number;
  cleared_ts: number | null;
  updated_ts: number | null;
  ack_ts: number | null;
  ack_by: string | null;
  ack_name: string | null;
  ack_note: string | null;
  resolved_ts: number | null;
  resolved_by: string | null;
  resolved_name: string | null;
  resolve_note: string | null;
}

interface AuditRow {
  ts: number;
  action: string;
  actor: string | null;
  actor_name: string | null;
  note: string | null;
  detail: string | null;
}

export function alertKey(service: string, alertId: string): string {
  return `${service}:${alertId}`;
}

/** Row -> named parameters for the upsert, so updates cannot drift from inserts. */
function toParams(row: AlertRow): Record<string, unknown> {
  return {
    key: row.key,
    alertId: row.alert_id,
    service: row.service,
    entity: row.entity,
    type: row.type,
    severity: row.severity,
    condition: row.condition,
    handling: row.handling,
    message: row.message,
    cause: row.cause,
    value: row.value,
    limit: row.limit,
    unit: row.unit,
    metadata: row.metadata,
    raisedTs: row.raised_ts,
    clearedTs: row.cleared_ts,
    updatedTs: row.updated_ts,
    ackTs: row.ack_ts,
    ackBy: row.ack_by,
    ackName: row.ack_name,
    ackNote: row.ack_note,
    resolvedTs: row.resolved_ts,
    resolvedBy: row.resolved_by,
    resolvedName: row.resolved_name,
    resolveNote: row.resolve_note,
  };
}

function handlingFor(ackTs: number | null, resolvedTs: number | null): AlertHandling {
  if (resolvedTs !== null) return 'resolved';
  if (ackTs !== null) return 'acknowledged';
  return 'unacknowledged';
}

function toAlert(row: AlertRow, audit: AlertAuditEntry[], atTs: number | null = null): PlatformAlert {
  // Replaying a past cursor must not show what happened after it: an alert
  // acknowledged at 10:40 is still unacknowledged at 10:30. Every transition
  // later than the cursor is projected away, so the alert reads as it did then.
  const afterCursor = (ts: number | null) => ts !== null && atTs !== null && ts > atTs;
  const ackTs = afterCursor(row.ack_ts) ? null : row.ack_ts;
  const resolvedTs = afterCursor(row.resolved_ts) ? null : row.resolved_ts;
  const clearedTs = afterCursor(row.cleared_ts) ? null : row.cleared_ts;
  return {
    key: row.key,
    alertId: row.alert_id,
    service: row.service,
    entity: row.entity,
    type: row.type,
    severity: row.severity as AlertSeverity,
    condition: (resolvedTs === null && clearedTs === null ? 'raised' : clearedTs === null ? row.condition : 'cleared') as PlatformAlert['condition'],
    handling: handlingFor(ackTs, resolvedTs),
    message: row.message,
    cause: row.cause,
    value: row.value,
    limit: row.limit,
    unit: row.unit,
    metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null,
    raisedTs: row.raised_ts,
    clearedTs,
    ackTs,
    ackBy: afterCursor(row.ack_ts) || !row.ack_by ? null : { code: row.ack_by, name: row.ack_name ?? row.ack_by },
    ackNote: afterCursor(row.ack_ts) ? null : row.ack_note,
    resolvedTs,
    resolvedBy:
      afterCursor(row.resolved_ts) || !row.resolved_by
        ? null
        : { code: row.resolved_by, name: row.resolved_name ?? row.resolved_by },
    resolveNote: afterCursor(row.resolved_ts) ? null : row.resolve_note,
    audit: atTs === null ? audit : audit.filter((entry) => entry.ts <= atTs),
  };
}

/**
 * Alert lifecycle store.
 *
 * The services publish a *condition* (`raised` / `cleared`). The platform adds
 * the operator workflow on top -- acknowledgement and resolution, each with the
 * researcher who did it and a free-text cause -- and keeps an append-only audit
 * trail so the alert panel can show who did what and when.
 */
export class AlertStore {
  private readonly upsertStatement: Database.Statement;
  private readonly getStatement: Database.Statement;
  private readonly auditStatement: Database.Statement;
  private readonly auditForKey: Database.Statement;
  private readonly listStatement: Database.Statement;
  private readonly countOpenStatement: Database.Statement;
  private readonly summaryStatement: Database.Statement;

  constructor(private readonly db: Database.Database) {
    this.upsertStatement = db.prepare(
      `INSERT INTO alerts (key, alert_id, service, entity, type, severity, condition, handling, message, cause,
                           value, "limit", unit, metadata, raised_ts, cleared_ts, updated_ts, ack_ts, ack_by,
                           ack_name, ack_note, resolved_ts, resolved_by, resolved_name, resolve_note)
       VALUES (@key, @alertId, @service, @entity, @type, @severity, @condition, @handling, @message, @cause,
               @value, @limit, @unit, @metadata, @raisedTs, @clearedTs, @updatedTs, @ackTs, @ackBy,
               @ackName, @ackNote, @resolvedTs, @resolvedBy, @resolvedName, @resolveNote)
       ON CONFLICT (key) DO UPDATE SET
         type = excluded.type, severity = excluded.severity, condition = excluded.condition,
         handling = excluded.handling, message = excluded.message, cause = excluded.cause,
         value = excluded.value, "limit" = excluded."limit", unit = excluded.unit,
         metadata = excluded.metadata, cleared_ts = excluded.cleared_ts, updated_ts = excluded.updated_ts,
         ack_ts = excluded.ack_ts, ack_by = excluded.ack_by, ack_name = excluded.ack_name,
         ack_note = excluded.ack_note, resolved_ts = excluded.resolved_ts,
         resolved_by = excluded.resolved_by, resolved_name = excluded.resolved_name,
         resolve_note = excluded.resolve_note`,
    );
    this.getStatement = db.prepare(`SELECT * FROM alerts WHERE key = ?`);
    this.auditStatement = db.prepare(
      `INSERT INTO alert_audit (key, ts, action, actor, actor_name, note, detail)
       VALUES (@key, @ts, @action, @actor, @actorName, @note, @detail)`,
    );
    this.auditForKey = db.prepare(`SELECT ts, action, actor, actor_name, note, detail FROM alert_audit WHERE key = ? ORDER BY ts ASC, id ASC`);
    this.listStatement = db.prepare(
      `SELECT * FROM alerts
       WHERE (@service IS NULL OR service = @service) AND (@atTs IS NULL OR raised_ts <= @atTs)
         AND (@includeCleared = 1 OR condition = 'raised')
       -- Operators work the unresolved pile first, then by severity, then newest:
       -- a scan can raise hundreds of per-dish warnings that are already cleared,
       -- and they must never push a live critical out of the page.
       ORDER BY (resolved_ts IS NOT NULL) ASC,
                CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
                raised_ts DESC
       LIMIT @limit`,
    );
    this.countOpenStatement = db.prepare(
      `SELECT COUNT(*) AS count FROM alerts WHERE condition = 'raised' AND resolved_ts IS NULL
         AND (@service IS NULL OR service = @service)`,
    );
    // Counted, not read: a busy week is longer than any page, and a total that
    // stops at the page size is a lie the operator cannot see.
    this.summaryStatement = db.prepare(
      `SELECT service, severity, handling, condition, (resolved_ts IS NULL) AS open, COUNT(*) AS count
       FROM alerts GROUP BY service, severity, handling, condition, open`,
    );
  }

  /** Raises or escalates an alert condition. Re-opening a resolved alert is audited. */
  raise(input: AlertRaiseInput): PlatformAlert {
    const key = alertKey(input.service, input.alertId);
    const existing = this.getRow(key);
    const metadata = input.metadata ? JSON.stringify(input.metadata) : null;

    if (!existing) {
      this.upsertStatement.run({
        key,
        alertId: input.alertId,
        service: input.service,
        entity: input.entity,
        type: input.type,
        severity: input.severity,
        condition: 'raised',
        handling: 'unacknowledged',
        message: input.message,
        cause: input.cause,
        value: input.value ?? null,
        limit: input.limit ?? null,
        unit: input.unit ?? null,
        metadata,
        raisedTs: input.ts,
        clearedTs: null,
        updatedTs: input.ts,
        ackTs: null,
        ackBy: null,
        ackName: null,
        ackNote: null,
        resolvedTs: null,
        resolvedBy: null,
        resolvedName: null,
        resolveNote: null,
      });
      this.audit(key, { ts: input.ts, action: 'raised', actor: null, note: input.cause, detail: input.message });
    } else {
      const escalated = input.severity !== existing.severity;
      const reopened = existing.resolved_ts !== null;
      const alreadyRaised = existing.condition === 'raised' && !escalated && !reopened;
      this.upsertStatement.run({
        key,
        alertId: input.alertId,
        service: input.service,
        entity: input.entity,
        type: input.type,
        severity: input.severity,
        condition: 'raised',
        handling: reopened ? 'unacknowledged' : handlingFor(existing.ack_ts, null),
        message: input.message,
        cause: input.cause,
        value: input.value ?? null,
        limit: input.limit ?? null,
        unit: input.unit ?? null,
        metadata,
        raisedTs: existing.raised_ts,
        clearedTs: null,
        updatedTs: input.ts,
        ackTs: reopened ? null : existing.ack_ts,
        ackBy: reopened ? null : existing.ack_by,
        ackName: reopened ? null : existing.ack_name,
        ackNote: reopened ? null : existing.ack_note,
        resolvedTs: null,
        resolvedBy: null,
        resolvedName: null,
        resolveNote: null,
      });
      if (reopened) {
        this.audit(key, { ts: input.ts, action: 'reopened', actor: null, note: input.cause, detail: input.message });
      } else if (escalated) {
        this.audit(key, {
          ts: input.ts,
          action: 'escalated',
          actor: null,
          note: input.cause,
          detail: `${existing.severity} -> ${input.severity}`,
        });
      } else if (!alreadyRaised) {
        this.audit(key, { ts: input.ts, action: 'raised', actor: null, note: input.cause, detail: input.message });
      }
    }
    return this.mustGet(key);
  }

  /** The service reports the condition no longer holds. Resolution is still manual. */
  clear(service: string, alertId: string, ts: number, cause = 'Condition cleared by the service'): PlatformAlert | null {
    const key = alertKey(service, alertId);
    const existing = this.getRow(key);
    if (!existing) return null;
    if (existing.condition === 'cleared') return this.toAlert(existing);
    this.upsertStatement.run({
      ...toParams(existing),
      condition: 'cleared',
      handling: handlingFor(existing.ack_ts, existing.resolved_ts),
      clearedTs: ts,
      updatedTs: ts,
    });
    this.audit(key, { ts, action: 'cleared', actor: null, note: cause, detail: null });
    return this.mustGet(key);
  }

  acknowledge(key: string, actor: AlertActor, note: string | null, ts: number): PlatformAlert | null {
    const existing = this.getRow(key);
    if (!existing) return null;
    if (existing.resolved_ts !== null) return this.toAlert(existing);
    this.upsertStatement.run({
      ...toParams(existing),
      handling: 'acknowledged',
      updatedTs: ts,
      ackTs: existing.ack_ts ?? ts,
      ackBy: actor.code,
      ackName: actor.name,
      ackNote: note ?? existing.ack_note,
    });
    this.audit(key, { ts, action: 'acknowledged', actor, note, detail: null });
    return this.mustGet(key);
  }

  /**
   * Marks an alert resolved. Refuses an alert nobody acknowledged: the exam
   * lifecycle is acknowledge *then* resolve, and quietly writing the resolver
   * in as the acknowledger would put a false signature in the audit trail.
   */
  resolve(key: string, actor: AlertActor, note: string | null, ts: number, cause: string | null): PlatformAlert | null {
    const existing = this.getRow(key);
    if (!existing) return null;
    if (existing.ack_ts === null) return null;
    this.upsertStatement.run({
      ...toParams(existing),
      handling: 'resolved',
      updatedTs: ts,
      ackTs: existing.ack_ts,
      ackBy: existing.ack_by,
      ackName: existing.ack_name,
      resolvedTs: ts,
      resolvedBy: actor.code,
      resolvedName: actor.name,
      resolveNote: note ?? null,
    });
    this.audit(key, { ts, action: 'resolved', actor, note, detail: cause });
    return this.mustGet(key);
  }

  /** Adds a free-text note without changing the lifecycle. */
  note(key: string, actor: AlertActor | null, note: string, ts: number): void {
    if (!this.getRow(key)) return;
    this.audit(key, { ts, action: 'note', actor, note, detail: null });
  }

  get(key: string): PlatformAlert | null {
    const row = this.getRow(key);
    return row ? this.toAlert(row) : null;
  }

  list(options: AlertListOptions = {}): PlatformAlert[] {
    const atTs = options.atTs ?? null;
    const rows = this.listStatement.all({
      service: options.service ?? null,
      atTs,
      includeCleared: options.includeCleared ? 1 : 0,
      limit: Math.min(options.limit ?? 200, 1000),
    }) as AlertRow[];
    const filtered = options.handling ? rows.filter((row) => row.handling === options.handling) : rows;
    return filtered.map((row) => this.toAlert(row, atTs));
  }

  summary(): AlertSummary {
    const rows = this.summaryStatement.all() as {
      service: string;
      severity: string;
      handling: string;
      condition: string;
      open: number;
      count: number;
    }[];
    const summary: AlertSummary = {
      total: 0,
      unacknowledged: 0,
      acknowledged: 0,
      resolved: 0,
      raised: 0,
      critical: 0,
      warning: 0,
      info: 0,
      byService: {},
      byServiceRaised: {},
    };
    for (const row of rows) {
      summary.total += row.count;
      if (row.handling === 'resolved') summary.resolved += row.count;
      else if (row.handling === 'acknowledged') summary.acknowledged += row.count;
      else summary.unacknowledged += row.count;

      // `raised` is the honest "active now" figure: a warning the service
      // cleared an hour ago still deserves a sign-off, but it is not an active
      // condition and must not inflate the operator's badge.
      if (row.condition === 'raised' && row.open === 1) {
        summary.raised += row.count;
        summary.byServiceRaised[row.service] = (summary.byServiceRaised[row.service] ?? 0) + row.count;
      }

      // Severity and the per-service pills describe what still needs an
      // operator, so a resolved alert leaves both alone.
      if (row.open !== 1) continue;
      if (row.severity === 'critical') summary.critical += row.count;
      else if (row.severity === 'warning') summary.warning += row.count;
      else summary.info += row.count;
      summary.byService[row.service] = (summary.byService[row.service] ?? 0) + row.count;
    }
    return summary;
  }

  countOpen(service?: string): number {
    const row = this.countOpenStatement.get({ service: service ?? null }) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private getRow(key: string): AlertRow | undefined {
    return this.getStatement.get(key) as AlertRow | undefined;
  }

  private toAlert(row: AlertRow, atTs: number | null = null): PlatformAlert {
    const audit = (this.auditForKey.all(row.key) as AuditRow[]).map((entry) => ({
      ts: entry.ts,
      action: entry.action as AlertAuditEntry['action'],
      actor: entry.actor ? { code: entry.actor, name: entry.actor_name ?? entry.actor } : null,
      note: entry.note,
      detail: entry.detail,
    }));
    return toAlert(row, audit, atTs);
  }

  private mustGet(key: string): PlatformAlert {
    const alert = this.get(key);
    if (!alert) throw new Error(`Alert disappeared: ${key}`);
    return alert;
  }

  private audit(key: string, entry: {
    ts: number;
    action: AlertAuditEntry['action'];
    actor: AlertActor | null;
    note: string | null;
    detail: string | null;
  }): void {
    this.auditStatement.run({
      key,
      ts: entry.ts,
      action: entry.action,
      actor: entry.actor?.code ?? null,
      actorName: entry.actor?.name ?? null,
      note: entry.note,
      detail: entry.detail,
    });
  }
}
