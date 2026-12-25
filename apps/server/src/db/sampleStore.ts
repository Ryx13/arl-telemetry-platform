import type Database from 'better-sqlite3';
import type { Sample, SeriesPoint } from '@arl/shared';

export interface SampleRow extends Sample {
  receivedAt: number;
}

/** Field names come from `$topology`, but never trust them in a JSON path. */
const FIELD_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export function assertFieldName(field: string): string {
  if (!FIELD_PATTERN.test(field)) {
    throw new Error(`Invalid telemetry field name: ${field}`);
  }
  return field;
}

export interface LatestQuery {
  service: string;
  atTs: number;
  /** Rows older than this are considered stale and not returned. */
  horizonMs: number;
}

export interface SeriesQuery {
  service: string;
  stream: string;
  field: string;
  entity?: string;
  fromTs: number;
  toTs: number;
  /** Number of buckets to produce; the caller usually asks for <= 240. */
  buckets: number;
}

export interface SeriesResult {
  points: SeriesPoint[];
  bucketMs: number;
  sampleCount: number;
}

interface RawSampleRow {
  service: string;
  entity: string;
  stream: string;
  ts: number;
  seq: number | null;
  data: string;
  backfill: number;
}

function toSample(row: RawSampleRow): Sample {
  return {
    service: row.service,
    entity: row.entity,
    stream: row.stream,
    ts: row.ts,
    seq: row.seq ?? 0,
    data: JSON.parse(row.data) as Record<string, unknown>,
    backfill: row.backfill === 1,
  };
}

/**
 * Raw telemetry storage. Writes are batched by the ingest engine; reads are
 * split between "newest row per entity/stream" (live + replay snapshots) and
 * bucketed aggregates (charts).
 */
export class SampleStore {
  private readonly insertStatement: Database.Statement;
  private readonly latestStatement: Database.Statement;
  private readonly rangeStatement: Database.Statement;
  private readonly lastTsStatement: Database.Statement;
  private readonly countStatement: Database.Statement;

  constructor(private readonly db: Database.Database) {
    this.insertStatement = db.prepare(
      `INSERT INTO samples (service, entity, stream, ts, seq, data, backfill, received_at)
       VALUES (@service, @entity, @stream, @ts, @seq, @data, @backfill, @receivedAt)`,
    );

    // Window-function "newest row per (entity, stream) at or before a time".
    // Used by replay frames and by the live snapshot bootstrap.
    this.latestStatement = db.prepare(
      `SELECT service, entity, stream, ts, seq, data, backfill FROM (
         SELECT service, entity, stream, ts, seq, data, backfill,
                ROW_NUMBER() OVER (PARTITION BY entity, stream ORDER BY ts DESC) AS rn
         FROM samples
         WHERE service = @service AND ts <= @atTs AND ts > @minTs
       ) WHERE rn = 1`,
    );

    this.rangeStatement = db.prepare(
      `SELECT service, entity, stream, ts, seq, data, backfill
       FROM samples
       WHERE service = @service AND stream = @stream AND ts >= @fromTs AND ts < @toTs
         AND (@entity IS NULL OR entity = @entity)
       ORDER BY ts ASC
       LIMIT @limit`,
    );

    this.lastTsStatement = db.prepare(`SELECT MAX(ts) AS ts FROM samples WHERE service = ?`);
    this.countStatement = db.prepare(
      `SELECT COUNT(*) AS count FROM samples WHERE service = ? AND ts >= ? AND ts < ?`,
    );
  }

  /** Writes a batch inside the caller's transaction. */
  insertMany(rows: SampleRow[]): number {
    for (const row of rows) {
      this.insertStatement.run({
        service: row.service,
        entity: row.entity,
        stream: row.stream,
        ts: row.ts,
        seq: Number.isFinite(row.seq) ? row.seq : null,
        data: JSON.stringify(row.data),
        backfill: row.backfill ? 1 : 0,
        receivedAt: row.receivedAt,
      });
    }
    return rows.length;
  }

  latestAt({ service, atTs, horizonMs }: LatestQuery): Sample[] {
    const rows = this.latestStatement.all({ service, atTs, minTs: atTs - horizonMs }) as RawSampleRow[];
    return rows.map(toSample);
  }

  range(params: {
    service: string;
    stream: string;
    fromTs: number;
    toTs: number;
    entity?: string;
    limit?: number;
  }): Sample[] {
    const rows = this.rangeStatement.all({
      service: params.service,
      stream: params.stream,
      fromTs: params.fromTs,
      toTs: params.toTs,
      entity: params.entity ?? null,
      limit: Math.min(params.limit ?? 50_000, 200_000),
    }) as RawSampleRow[];
    return rows.map(toSample);
  }

  lastTs(service: string): number | null {
    const row = this.lastTsStatement.get(service) as { ts: number | null } | undefined;
    return row?.ts ?? null;
  }

  count(service: string, fromTs: number, toTs: number): number {
    const row = this.countStatement.get(service, fromTs, toTs) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  /**
   * Bucketed aggregate used by every chart. `json_extract` keeps the schema
   * generic: a new stream or field needs no migration, only `$topology`.
   */
  series(query: SeriesQuery): SeriesResult {
    const field = assertFieldName(query.field);
    const span = Math.max(query.toTs - query.fromTs, 1000);
    const bucketMs = Math.max(Math.ceil(span / Math.max(query.buckets, 1)), 1000);
    const jsonPath = `$.${field}`;

    const statement = this.db.prepare(
      `SELECT CAST(ts / @bucketMs AS INTEGER) * @bucketMs AS bucket,
              AVG(json_extract(data, @path)) AS value,
              MIN(json_extract(data, @path)) AS minValue,
              MAX(json_extract(data, @path)) AS maxValue,
              COUNT(json_extract(data, @path)) AS n
       FROM samples
       WHERE service = @service AND stream = @stream AND ts >= @fromTs AND ts < @toTs
         AND (@entity IS NULL OR entity = @entity)
       GROUP BY bucket
       ORDER BY bucket ASC`,
    );

    const rows = statement.all({
      bucketMs,
      path: jsonPath,
      service: query.service,
      stream: query.stream,
      fromTs: query.fromTs,
      toTs: query.toTs,
      entity: query.entity ?? null,
    }) as { bucket: number; value: number | null; minValue: number | null; maxValue: number | null; n: number }[];

    let sampleCount = 0;
    const points: SeriesPoint[] = rows.map((row) => {
      sampleCount += row.n;
      return {
        ts: row.bucket,
        value: row.value === null ? null : Number(row.value.toFixed(4)),
        min: row.minValue === null ? null : Number(row.minValue.toFixed(4)),
        max: row.maxValue === null ? null : Number(row.maxValue.toFixed(4)),
      };
    });

    return { points, bucketMs, sampleCount };
  }
}
