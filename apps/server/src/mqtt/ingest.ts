import { readFileSync } from 'node:fs';
import mqtt, { type MqttClient } from 'mqtt';
import type {
  CommandAck,
  IngestStats,
  Sample,
  ServiceEvent,
  ServiceTopology,
  StateChange,
} from '@arl/shared';
import type { AppConfig } from '../config/env';
import type { Logger } from '../logger';
import type { EventRow } from '../db/eventStore';
import type { SampleRow } from '../db/sampleStore';
import { parseTopic, subscriptionFilter, type ParsedTopic } from '../core/topics';

/** Window used for the dashboard's message-rate readout, in seconds. */
const RATE_WINDOW_S = 60;

export interface IngestSink {
  /** Persists a telemetry batch inside a single SQLite transaction. */
  writeSamples(rows: SampleRow[]): void;
  writeState(change: StateChange): void;
  writeEvent(event: EventRow): void;
  writeTopology(service: string, ts: number, topology: ServiceTopology): void;
}

export interface IngestHandlers {
  /** Called for every parsed telemetry sample, before it reaches SQLite. */
  onSample?(sample: Sample): void;
  /** Called once a batch has been committed. */
  onBatch?(samples: Sample[]): void;
  onState?(change: StateChange): void;
  onEvent?(event: ServiceEvent): void;
  onTopology?(service: string, topology: ServiceTopology): void;
  onAck?(ack: CommandAck): void;
  onStatus?(stats: IngestStats): void;
}

/** Fixed-capacity FIFO that overwrites the oldest entry when full. */
class RingBuffer<T> {
  private readonly items: (T | undefined)[];
  private head = 0;
  private size = 0;

  constructor(private readonly capacity: number) {
    this.items = new Array<T | undefined>(capacity);
  }

  push(item: T): boolean {
    if (this.size === this.capacity) {
      this.items[this.head] = item;
      this.head = (this.head + 1) % this.capacity;
      return false;
    }
    this.items[(this.head + this.size) % this.capacity] = item;
    this.size += 1;
    return true;
  }

  /** Removes up to `count` items in arrival order. */
  take(count: number): T[] {
    const out: T[] = [];
    const n = Math.min(count, this.size);
    for (let i = 0; i < n; i += 1) {
      const item = this.items[this.head];
      if (item !== undefined) out.push(item);
      this.items[this.head] = undefined;
      this.head = (this.head + 1) % this.capacity;
    }
    this.size -= n;
    return out;
  }

  get length(): number {
    return this.size;
  }

  clear(): void {
    this.items.fill(undefined);
    this.head = 0;
    this.size = 0;
  }
}

interface ParsedMessage {
  sample?: Sample;
  state?: StateChange;
  event?: ServiceEvent;
  topology?: { service: string; payload: ServiceTopology };
  ack?: CommandAck;
}

const ENVELOPE_KEYS = new Set(['v', 'ts', 'seq', 'entity']);

function asRecord(body: unknown): Record<string, unknown> | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

function asTimestamp(value: unknown): number | null {
  const ts = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  // Accept seconds as well as milliseconds: some publishers emit `ts` in s.
  return ts < 1e12 ? Math.round(ts * 1000) : Math.round(ts);
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * MQTT subscriber for the whole platform.
 *
 * Every ARL service publishes the same six topic families, so one subscriber
 * and one parser serve all of them. Services register with the platform and
 * receive their slice of the stream; nothing here is service-specific.
 */
export class IngestEngine {
  private client: MqttClient | null = null;
  private readonly bulk: RingBuffer<Sample>;
  private readonly lastSeq = new Map<string, number>();
  private readonly startedAt = Date.now();
  /** Per-second arrival counters, used for the headline message rate. */
  private readonly arrivalBuckets = new Map<number, number>();
  private flushTimer: NodeJS.Timeout | null = null;
  private flushScheduled = false;
  private statsTimer: NodeJS.Timeout | null = null;
  private connected = false;
  private received = 0;
  private written = 0;
  private dropped = 0;
  private parseErrors = 0;
  private sequenceGaps = 0;
  private lastMessageTs: number | null = null;
  private readonly ackWaiters = new Map<string, (ack: CommandAck) => void>();

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly sink: IngestSink,
    private readonly handlers: IngestHandlers = {},
  ) {
    this.bulk = new RingBuffer<Sample>(config.ingest.queueCapacity);
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(): void {
    const { url, clientId, username, password, caFile, certFile, keyFile } = this.config.mqtt;
    this.logger.info('connecting to broker', { url, clientId });

    this.client = mqtt.connect(url, {
      clientId,
      username,
      password,
      clean: true,
      reconnectPeriod: 2_000,
      connectTimeout: 10_000,
      keepalive: 30,
      // Commands must not be silently dropped while offline.
      queueQoSZero: false,
      resubscribe: false,
      ...(caFile ? { ca: readFileSync(caFile) } : {}),
      ...(certFile ? { cert: readFileSync(certFile) } : {}),
      ...(keyFile ? { key: readFileSync(keyFile) } : {}),
    });

    this.client.on('connect', () => {
      this.connected = true;
      const filter = subscriptionFilter();
      this.client?.subscribe(filter, { qos: 1 }, (error) => {
        if (error) this.logger.error('subscribe failed', { filter, error: error.message });
        else this.logger.info('subscribed', { filter });
      });
      this.emitStatus();
    });

    this.client.on('close', () => {
      this.connected = false;
      this.emitStatus();
    });

    this.client.on('error', (error) => {
      this.logger.warn('broker error', { error: error.message, code: (error as NodeJS.ErrnoException).code });
    });

    // A broker that accepts TCP and then drops the CONNECT (bad credentials,
    // unmet protocol rule) is otherwise invisible: mqtt never emits `error` for
    // it, only `offline`, which is why the platform used to sit silently
    // disconnected while /api/health reported `connected: false`.
    this.client.on('offline', () => this.logger.warn('broker offline'));
    this.client.on('reconnect', () => this.logger.debug('broker reconnecting'));

    this.client.on('message', (topic, payload, packet) => {
      try {
        this.handleMessage(topic, payload, packet.retain === true);
      } catch (error) {
        this.parseErrors += 1;
        this.logger.debug('message rejected', { topic, error: (error as Error).message });
      }
    });

    this.flushTimer = setInterval(() => this.flush(), this.config.ingest.flushIntervalMs);
    this.flushTimer.unref?.();
    this.statsTimer = setInterval(() => this.emitStatus(), 1_000);
    this.statsTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.flush();
    await new Promise<void>((resolve) => {
      if (!this.client) return resolve();
      this.client.end(false, {}, () => resolve());
    });
    this.client = null;
  }

  // -------------------------------------------------------------------------
  // Publishing (controls)
  // -------------------------------------------------------------------------

  publish(topic: string, payload: unknown, qos: 0 | 1 | 2 = 1): Promise<void> {
    const client = this.client;
    if (!client || !this.connected) {
      return Promise.reject(new Error('Broker not connected'));
    }
    return new Promise<void>((resolve, reject) => {
      client.publish(topic, JSON.stringify(payload), { qos }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  /** Resolves when the service acknowledges `commandId`, or `null` on timeout. */
  waitForAck(commandId: string, timeoutMs: number): Promise<CommandAck | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.ackWaiters.delete(commandId);
        resolve(null);
      }, timeoutMs);
      timer.unref?.();
      this.ackWaiters.set(commandId, (ack) => {
        clearTimeout(timer);
        this.ackWaiters.delete(commandId);
        resolve(ack);
      });
    });
  }

  // -------------------------------------------------------------------------
  // Message handling
  // -------------------------------------------------------------------------

  private handleMessage(topic: string, payload: Buffer, retained: boolean): void {
    const parsed = parseTopic(topic);
    if (!parsed) return;
    const text = payload.toString('utf8');
    if (text.length === 0 || text.length > 512_000) {
      this.parseErrors += 1;
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      this.parseErrors += 1;
      return;
    }

    const message = this.parseBody(parsed, body, retained);
    if (!message) {
      this.parseErrors += 1;
      return;
    }

    this.received += 1;
    this.lastMessageTs = Date.now();
    this.markArrival();

    if (message.topology) {
      this.sink.writeTopology(message.topology.service, Date.now(), message.topology.payload);
      this.handlers.onTopology?.(message.topology.service, message.topology.payload);
      return;
    }
    if (message.ack) {
      this.ackWaiters.get(message.ack.command_id)?.(message.ack);
      this.handlers.onAck?.(message.ack);
      return;
    }
    if (message.state) {
      this.sink.writeState(message.state);
      this.handlers.onState?.(message.state);
      return;
    }
    if (message.event) {
      const { service, kind, entity, ts, seq, payload: eventPayload } = message.event;
      this.sink.writeEvent({ service, kind, entity, ts, seq, payload: eventPayload });
      this.handlers.onEvent?.(message.event);
      return;
    }
    if (message.sample) {
      // Control-plane messages (state/events/topology/ack) are written inline;
      // telemetry goes through the bounded queue because it is the high rate path.
      if (!this.bulk.push(message.sample)) this.dropped += 1;
      this.handlers.onSample?.(message.sample);
      if (this.bulk.length >= this.config.ingest.batchSize) this.scheduleFlush();
    }
  }

  private parseBody(parsed: ParsedTopic, body: unknown, retained: boolean): ParsedMessage | null {
    const record = asRecord(body);
    if (!record) return null;
    const { service, category } = parsed;

    if (category === 'topology') {
      const topology = body as ServiceTopology;
      if (!Array.isArray(topology.entities) || !Array.isArray(topology.streams)) return null;
      return { topology: { service, payload: { ...topology, service } } };
    }

    if (category === 'ack') {
      const ack = body as CommandAck;
      if (typeof ack.command_id !== 'string' || typeof ack.state !== 'string') return null;
      return { ack };
    }

    const ts = asTimestamp(record.ts);
    if (ts === null) return null;
    const entity = asText(record.entity) ?? parsed.entity;
    if (!entity) return null;

    if (category === 'state') {
      const item = asText(record.item) ?? parsed.name;
      if (!item) return null;
      return { state: { service, entity, item, ts, value: record.value ?? null } };
    }

    if (category === 'events') {
      return {
        event: {
          service,
          // The topic carries the event kind (`events/alert`, `events/scan`);
          // the payload may add a sub-state such as `started`/`completed`.
          kind: parsed.name ?? asText(record.event) ?? 'event',
          entity,
          ts,
          seq: typeof record.seq === 'number' ? record.seq : null,
          payload: record,
        },
      };
    }

    // telemetry
    const stream = parsed.name;
    if (!stream) return null;
    const seq = typeof record.seq === 'number' && Number.isFinite(record.seq) ? record.seq : 0;
    const topicKey = `${service}/${entity}/${stream}`;
    const previous = this.lastSeq.get(topicKey);
    if (previous !== undefined) {
      if (seq === previous) return null; // broker redelivery, not new data
      // A lower seq means the publisher restarted; only forward gaps are losses.
      if (seq > previous + 1 && !retained) this.sequenceGaps += 1;
    }
    this.lastSeq.set(topicKey, seq);

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (!ENVELOPE_KEYS.has(key)) data[key] = value;
    }

    return {
      sample: {
        service,
        entity,
        stream,
        ts,
        seq,
        data,
        backfill: record.backfill === true,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setImmediate(() => {
      this.flushScheduled = false;
      this.flush();
    });
  }

  private flush(): void {
    if (this.bulk.length === 0) {
      this.emitStatus();
      return;
    }
    const receivedAt = Date.now();
    let total = 0;
    // Drain in batches so a burst does not hold the event loop for long.
    while (this.bulk.length > 0) {
      const batch = this.bulk.take(this.config.ingest.batchSize);
      if (batch.length === 0) break;
      const rows: SampleRow[] = batch.map((sample) => ({ ...sample, receivedAt }));
      try {
        this.sink.writeSamples(rows);
        total += rows.length;
        this.written += rows.length;
        this.handlers.onBatch?.(batch);
      } catch (error) {
        this.logger.error('telemetry write failed', { error: (error as Error).message, size: rows.length });
        break;
      }
      if (total > this.config.ingest.batchSize * 8) break;
    }
    if (total > 0) this.logger.debug('telemetry flushed', { rows: total, queue: this.bulk.length });
    this.emitStatus();
  }

  // -------------------------------------------------------------------------
  // Stats
  // -------------------------------------------------------------------------

  private markArrival(): void {
    const second = Math.floor(Date.now() / 1000);
    this.arrivalBuckets.set(second, (this.arrivalBuckets.get(second) ?? 0) + 1);
    // Keep a minute of buckets. A five-second window reads as zero for services
    // that publish in bursts (RTA sends 100 samples every 120 s), which looks
    // like a dead feed in the UI.
    if (this.arrivalBuckets.size > 70) {
      for (const key of this.arrivalBuckets.keys()) if (key < second - RATE_WINDOW_S) this.arrivalBuckets.delete(key);
    }
  }

  stats(): IngestStats {
    const now = Date.now();
    const second = Math.floor(now / 1000);
    let recent = 0;
    for (const [bucket, count] of this.arrivalBuckets) if (bucket > second - RATE_WINDOW_S) recent += count;
    const elapsed = Math.max(1, Math.min(RATE_WINDOW_S, Math.floor((now - this.startedAt) / 1000) || 1));
    return {
      connected: this.connected,
      broker: this.config.mqtt.url,
      received: this.received,
      written: this.written,
      dropped: this.dropped,
      parseErrors: this.parseErrors,
      sequenceGaps: this.sequenceGaps,
      queueDepth: this.bulk.length,
      lastMessageTs: this.lastMessageTs,
      messagesPerSecond: Math.round((recent / elapsed) * 10) / 10,
      uptimeMs: now - this.startedAt,
    };
  }

  private emitStatus(): void {
    this.handlers.onStatus?.(this.stats());
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /** Clears in-flight state without touching the broker connection. */
  resetCounters(): void {
    this.bulk.clear();
    this.lastSeq.clear();
    this.received = 0;
    this.written = 0;
    this.dropped = 0;
    this.parseErrors = 0;
    this.sequenceGaps = 0;
  }
}
