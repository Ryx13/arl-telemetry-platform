import { EventEmitter } from 'node:events';
import type {
  AlertActor,
  CommandAck,
  IngestStats,
  PlatformAlert,
  RawFeed,
  Sample,
  ServiceEvent,
  ServiceSnapshot,
  ServiceTopology,
  StateChange,
} from '@arl/shared';
import type { AppConfig } from './config/env';
import type { Logger } from './logger';
import type { Db } from './db/database';
import { SampleStore, type SampleRow } from './db/sampleStore';
import { StateStore } from './db/stateStore';
import { EventStore } from './db/eventStore';
import { TopologyStore } from './db/topologyStore';
import { CommandStore } from './db/commandStore';
import { AlertStore } from './alerts/alertStore';
import { AlertEngine } from './alerts/alertEngine';
import { LiveIndex } from './core/liveIndex';
import { LiveDataView, ReplayDataView } from './core/views';
import type { DataView, ServiceModule } from './core/types';
import { SafeguardRegistryImpl } from './core/safeguards';
import { IngestEngine, type IngestSink } from './mqtt/ingest';
import { SERVICES, serviceDescriptor } from './services/registry';

export interface PlatformDeps {
  config: AppConfig;
  logger: Logger;
  db: Db;
}

/** Events kept per service for the recent-events panel and module context. */
const EVENT_RING = 120;

/**
 * Source of a view when replay is driving the dashboard. Registered by the
 * replay controller; when it returns null the platform serves live data.
 */
export interface ViewOverride {
  viewFor(service: string): DataView | null;
}

/**
 * Platform container: owns the database, the ingestion engine and the registry
 * of service modules. A module contributes only a view model and safeguards --
 * everything else (transport, persistence, alerts, replay) lives here.
 */
export class Platform {
  readonly db: Db;
  readonly samples: SampleStore;
  readonly states: StateStore;
  readonly events: EventStore;
  readonly topologies: TopologyStore;
  readonly commands: CommandStore;
  readonly alerts: AlertStore;
  readonly alertEngine: AlertEngine;
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly safeguards: SafeguardRegistryImpl;

  /** Fires `ack`, `stats` and `command` for the realtime layer. */
  readonly bus = new EventEmitter();

  private readonly indexes = new Map<string, LiveIndex>();
  private readonly modules = new Map<string, ServiceModule>();
  private readonly recentEvents = new Map<string, ServiceEvent[]>();
  private readonly ingest: IngestEngine;
  private readonly writeBatch: (rows: SampleRow[]) => void;
  private viewOverride: ViewOverride | null = null;

  constructor(deps: PlatformDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.logger = deps.logger;
    this.safeguards = new SafeguardRegistryImpl();
    this.samples = new SampleStore(deps.db.handle);
    this.states = new StateStore(deps.db.handle);
    this.events = new EventStore(deps.db.handle);
    this.topologies = new TopologyStore(deps.db.handle);
    this.commands = new CommandStore(deps.db.handle);
    this.alerts = new AlertStore(deps.db.handle);
    this.alertEngine = new AlertEngine(this.alerts, deps.logger.child('alerts'), (alert) =>
      this.bus.emit('alert', alert),
    );

    for (const service of SERVICES) {
      this.indexes.set(service.id, new LiveIndex());
      this.recentEvents.set(service.id, []);
    }

    // One transaction per flush: SQLite commits once for up to `batchSize` rows.
    this.writeBatch = deps.db.handle.transaction((rows: SampleRow[]) => {
      this.samples.insertMany(rows);
    });

    const sink: IngestSink = {
      writeSamples: (rows) => this.writeBatch(rows),
      writeState: (change) => this.states.upsert(change),
      writeEvent: (event) => this.events.insert(event),
      writeTopology: (service, ts, topology) => this.topologies.save(service, ts, topology),
    };

    this.ingest = new IngestEngine(this.config, this.logger.child('mqtt'), sink, {
      onSample: (sample) => this.indexFor(sample.service)?.applySamples([sample]),
      // One queue serves every service, so a flush can mix services: group the
      // batch before handing it to a module, or RTA would receive LWM's rows.
      onBatch: (batch) => {
        const byService = new Map<string, Sample[]>();
        for (const sample of batch) {
          const list = byService.get(sample.service);
          if (list) list.push(sample);
          else byService.set(sample.service, [sample]);
        }
        for (const [service, samples] of byService) this.modules.get(service)?.onSamples?.(samples);
      },
      onState: (change) => this.handleState(change),
      onEvent: (event) => this.handleEvent(event),
      onTopology: (service, topology) => this.modules.get(service)?.onTopology?.(topology),
      onAck: (ack) => this.bus.emit('ack', ack),
      onStatus: (stats) => this.bus.emit('stats', stats),
    });
  }

  // -------------------------------------------------------------------------
  // Wiring
  // -------------------------------------------------------------------------

  register(module: ServiceModule): void {
    const { id } = module.descriptor;
    if (!serviceDescriptor(id)) throw new Error(`Unknown service: ${id}`);
    if (this.modules.has(id)) throw new Error(`Service already registered: ${id}`);
    this.modules.set(id, module);
    module.registerSafeguards?.(this.safeguards);
    const topology = this.topologies.all().get(id);
    if (topology) module.onTopology?.(topology);
    this.logger.info('service registered', { service: id, safeguards: this.safeguards.controls().length });
  }

  module(service: string): ServiceModule | undefined {
    return this.modules.get(service);
  }

  setViewOverride(override: ViewOverride | null): void {
    this.viewOverride = override;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(): void {
    this.hydrate();
    this.ingest.start();
  }

  /**
   * Seeds the live view from SQLite before subscribing to the broker.
   *
   * Without this a refresh or a restart shows an empty dashboard until the
   * service's next publish, which for RTA is up to two minutes away. The newest
   * value per entity is already persisted, so the operator sees the last known
   * picture immediately, with an honest age next to it.
   */
  private hydrate(): void {
    const now = Date.now();
    const horizonMs = this.config.ingest.retentionHours * 3_600_000;
    for (const service of SERVICES) {
      const index = this.indexFor(service.id);
      const samples = this.samples.latestAt({ service: service.id, atTs: now, horizonMs });
      if (samples.length > 0) index.applySamples(samples);

      const states = this.states.forService(service.id);
      if (states.length > 0) {
        index.applyStates(
          states.map((record) => ({
            service: record.service,
            entity: record.entity,
            item: record.item,
            ts: record.ts,
            value: record.value,
          })),
        );
      }

      const events = this.events.recent({ service: service.id, limit: EVENT_RING });
      if (events.length > 0) this.recentEvents.set(service.id, events);

      if (samples.length > 0 || states.length > 0) {
        this.logger.info('live view hydrated', {
          service: service.id,
          samples: samples.length,
          states: states.length,
          events: events.length,
        });
      }
    }
  }

  async stop(): Promise<void> {
    await this.ingest.stop();
  }

  // -------------------------------------------------------------------------
  // Messaging (used by the command pipeline)
  // -------------------------------------------------------------------------

  publish(topic: string, payload: unknown): Promise<void> {
    return this.ingest.publish(topic, payload);
  }

  waitForAck(commandId: string, timeoutMs: number): Promise<CommandAck | null> {
    return this.ingest.waitForAck(commandId, timeoutMs);
  }

  get connected(): boolean {
    return this.ingest.isConnected;
  }

  ingestStats(): IngestStats {
    return this.ingest.stats();
  }

  // -------------------------------------------------------------------------
  // Views
  // -------------------------------------------------------------------------

  view(service: string): DataView {
    const replay = this.viewOverride?.viewFor(service) ?? null;
    if (replay) return replay;
    return new LiveDataView({
      service,
      topology: this.topology(service),
      nowTs: Date.now(),
      index: this.indexFor(service),
      events: this.recentFor(service),
      activeAlerts: () => this.alerts.countOpen(service),
    });
  }

  topology(service: string): ServiceTopology | null {
    return this.topologies.all().get(service) ?? null;
  }

  snapshot(service: string): ServiceSnapshot | null {
    const module = this.modules.get(service);
    if (!module) return null;
    return module.snapshot(this.view(service));
  }

  snapshots(): ServiceSnapshot[] {
    const out: ServiceSnapshot[] = [];
    for (const service of SERVICES) {
      const snapshot = this.snapshot(service.id);
      if (snapshot) out.push(snapshot);
    }
    return out;
  }

  /**
   * Topology-driven feed. Works for any service, including one whose module has
   * not been loaded yet, which is what makes the shell service-agnostic.
   */
  rawFeed(service: string): RawFeed {
    const view = this.view(service);
    const topology = view.topology;
    const streams = (topology?.streams ?? []).map((spec) => {
      const stream = spec.topic.split('/').pop() ?? spec.topic;
      return {
        stream,
        periodS: spec.period_s ?? null,
        fields: spec.fields,
        rows: view.samples(stream).map((sample) => ({
          entity: sample.entity,
          ts: sample.ts,
          seq: sample.seq,
          backfill: sample.backfill,
          values: sample.data,
        })),
      };
    });

    return {
      service,
      mode: view.mode,
      ts: view.nowTs,
      topologyAvailable: topology !== null,
      version: topology?.version ?? null,
      streams,
      state: (topology?.state ?? []).flatMap((spec) =>
        view.states(spec.topic.split('/').pop() ?? spec.topic).map((entry) => ({
          entity: entry.entity,
          item: spec.topic.split('/').pop() ?? spec.topic,
          ts: entry.ts,
          value: entry.value,
        })),
      ),
      events: view.events([], 40).map((event) => ({
        ts: event.ts,
        kind: event.kind,
        entity: event.entity,
        payload: event.payload,
      })),
    };
  }

  /** Timeline of everything the platform could replay, in milliseconds. */
  dataExtent(): { fromTs: number | null; toTs: number | null } {
    const row = this.db.handle
      .prepare(`SELECT MIN(ts) AS fromTs, MAX(ts) AS toTs FROM samples`)
      .get() as { fromTs: number | null; toTs: number | null };
    return { fromTs: row?.fromTs ?? null, toTs: row?.toTs ?? null };
  }

  /** Replay views reuse the same SQLite readers as the live dashboards. */
  replayView(
    service: string,
    atTs: number,
    windowMs: number,
  ): ReplayDataView {
    const samples = this.samples.latestAt({ service, atTs, horizonMs: windowMs });
    const states = this.states.atTime(service, atTs).map((record) => ({
      service: record.service,
      entity: record.entity,
      item: record.item,
      ts: record.ts,
      value: record.value,
    }));
    const events = this.events.recent({ service, atTs, limit: 60 });

    // A module that derives something from history (RTA's scan image) asks for
    // the streams it needs; everyone else keeps the newest-value window.
    const history = new Map<string, Sample[]>();
    for (const stream of this.modules.get(service)?.historyStreams ?? []) {
      history.set(
        stream,
        this.samples.range({ service, stream, fromTs: atTs - windowMs, toTs: atTs + 1, limit: 80_000 }),
      );
    }

    return new ReplayDataView({
      service,
      topology: this.topology(service),
      nowTs: atTs,
      samples,
      states,
      events,
      history,
      activeAlerts: () => this.alerts.countOpen(service),
    });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private indexFor(service: string): LiveIndex {
    let index = this.indexes.get(service);
    if (!index) {
      index = new LiveIndex();
      this.indexes.set(service, index);
      this.recentEvents.set(service, []);
    }
    return index;
  }

  private recentFor(service: string): ServiceEvent[] {
    return this.recentEvents.get(service) ?? [];
  }

  // -------------------------------------------------------------------------
  // Alert handling
  // -------------------------------------------------------------------------

  /**
   * Operator workflow on top of the services' alert conditions. Acknowledgement
   * and resolution are attributed to a verified researcher and broadcast, so
   * every open dashboard follows the annunciator without polling.
   */
  acknowledgeAlert(key: string, actor: AlertActor, note: string | null): PlatformAlert | null {
    const alert = this.alerts.acknowledge(key, actor, note, Date.now());
    if (alert) this.bus.emit('alert', alert);
    return alert;
  }

  resolveAlert(key: string, actor: AlertActor, note: string, cause: string | null): PlatformAlert | null {
    const alert = this.alerts.resolve(key, actor, note, Date.now(), cause);
    if (alert) this.bus.emit('alert', alert);
    return alert;
  }

  private handleState(change: StateChange): void {
    this.indexFor(change.service).applyStates([change]);
    this.modules.get(change.service)?.onState?.([change]);
  }

  private handleEvent(event: ServiceEvent): void {
    const list = this.recentEvents.get(event.service) ?? [];
    list.unshift(event);
    if (list.length > EVENT_RING) list.length = EVENT_RING;
    this.recentEvents.set(event.service, list);
    this.modules.get(event.service)?.onEvent?.(event);
    this.alertEngine.handle(event);
    this.bus.emit('event', event);
  }

  /** Clears in-memory state; used by tests and the reset endpoint. */
  reset(): void {
    for (const index of this.indexes.values()) index.reset();
    for (const list of this.recentEvents.values()) list.length = 0;
    for (const module of this.modules.values()) module.reset?.();
    this.ingest.resetCounters();
  }

  /** Convenience for modules that need the newest sample across entities. */
  static newestTs(samples: Sample[]): number | null {
    let newest: number | null = null;
    for (const sample of samples) if (newest === null || sample.ts > newest) newest = sample.ts;
    return newest;
  }
}
