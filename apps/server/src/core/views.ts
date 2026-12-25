import type { EntitySpec, Sample, ServiceEvent, ServiceTopology, StateChange } from '@arl/shared';
import type { DataView } from './types';
import type { LiveIndex } from './liveIndex';
import { matchTopicPattern } from './topics';

/** Everything a view needs that is not the data itself. */
interface ViewBase {
  service: string;
  topology: ServiceTopology | null;
  nowTs: number;
  activeAlerts: () => number;
}

abstract class BaseView implements DataView {
  readonly service: string;
  readonly topology: ServiceTopology | null;
  readonly nowTs: number;
  readonly mode: DataView['mode'];
  private readonly alertCount: () => number;

  protected constructor(base: ViewBase, mode: DataView['mode']) {
    this.service = base.service;
    this.topology = base.topology;
    this.nowTs = base.nowTs;
    this.alertCount = base.activeAlerts;
    this.mode = mode;
  }

  abstract sample(stream: string, entity: string): Sample | undefined;
  abstract samples(stream: string): Sample[];
  abstract state<T = unknown>(entity: string, item: string): T | undefined;
  abstract states(item: string): { entity: string; ts: number; value: unknown }[];
  abstract events(kinds: string[], limit: number): ServiceEvent[];

  entities(kind?: string): EntitySpec[] {
    const all = this.topology?.entities ?? [];
    return kind ? all.filter((entity) => entity.kind === kind) : all;
  }

  entity(id: string): EntitySpec | undefined {
    return this.topology?.entities.find((candidate) => candidate.id === id);
  }

  get stalenessS(): number | null {
    const newest = this.newestObservationTs();
    if (newest === null) return null;
    return Math.max(0, Math.round((this.nowTs - newest) / 1000));
  }

  activeAlertCount(): number {
    return this.alertCount();
  }

  /**
   * Newest timestamp of any observation, telemetry or control plane. A service
   * whose streams are slow (RTA publishes normal telemetry every 120 s) is
   * still alive the moment it reports state or an event.
   */
  protected abstract newestObservationTs(): number | null;

  /** Entities listed by the topology for a stream pattern (`+` wildcards allowed). */
  protected entitiesForStream(pattern: string): string[] {
    const entities = this.topology?.entities ?? [];
    const stream = pattern.split('/').pop() ?? '';
    return entities
      .filter((entity) => matchTopicPattern(pattern, `arl/${this.service}/${entity.id}/telemetry/${stream}`))
      .map((entity) => entity.id);
  }
}

export interface LiveViewOptions extends ViewBase {
  index: LiveIndex;
  events: ServiceEvent[];
}

/** Live projection: newest values already held in memory. */
export class LiveDataView extends BaseView {
  private readonly index: LiveIndex;
  private readonly recent: ServiceEvent[];

  constructor(options: LiveViewOptions) {
    super(options, 'live');
    this.index = options.index;
    this.recent = options.events;
  }

  sample(stream: string, entity: string): Sample | undefined {
    return this.index.sample(stream, entity);
  }

  samples(stream: string): Sample[] {
    return this.index.samples(stream).sort((a, b) => a.entity.localeCompare(b.entity));
  }

  state<T = unknown>(entity: string, item: string): T | undefined {
    return this.index.state(entity, item) as T | undefined;
  }

  states(item: string): { entity: string; ts: number; value: unknown }[] {
    return this.index.stateEntries(item);
  }

  events(kinds: string[], limit: number): ServiceEvent[] {
    const filtered = kinds.length > 0 ? this.recent.filter((event) => kinds.includes(event.kind)) : this.recent;
    return filtered.slice(0, limit);
  }

  protected newestObservationTs(): number | null {
    const newest = this.index.newestTs;
    const eventTs = this.recent[0]?.ts ?? null;
    if (newest === null) return eventTs;
    if (eventTs === null) return newest;
    return Math.max(newest, eventTs);
  }
}

export interface ReplayViewOptions extends ViewBase {
  /** Rows loaded from SQLite for `nowTs` (newest per entity/stream within the window). */
  samples: Sample[];
  states: StateChange[];
  events: ServiceEvent[];
  /** Full history of the streams a module asked for, keyed by stream name. */
  history?: Map<string, Sample[]>;
}

/** Replay projection: the same interface, answered from a SQLite window. */
export class ReplayDataView extends BaseView {
  private readonly byStream = new Map<string, Map<string, Sample>>();
  private readonly byState = new Map<string, { ts: number; value: unknown }>();
  private readonly recent: ServiceEvent[];
  private readonly historyByStream: Map<string, Sample[]>;

  constructor(options: ReplayViewOptions) {
    super(options, 'replay');
    this.historyByStream = options.history ?? new Map<string, Sample[]>();
    for (const sample of options.samples) {
      let entities = this.byStream.get(sample.stream);
      if (!entities) {
        entities = new Map<string, Sample>();
        this.byStream.set(sample.stream, entities);
      }
      const existing = entities.get(sample.entity);
      if (!existing || sample.ts > existing.ts) entities.set(sample.entity, sample);
    }
    for (const change of options.states) {
      this.byState.set(`${change.entity}|${change.item}`, { ts: change.ts, value: change.value });
    }
    this.recent = options.events;
  }

  sample(stream: string, entity: string): Sample | undefined {
    return this.byStream.get(stream)?.get(entity);
  }

  samples(stream: string): Sample[] {
    return [...(this.byStream.get(stream)?.values() ?? [])].sort((a, b) => a.entity.localeCompare(b.entity));
  }

  state<T = unknown>(entity: string, item: string): T | undefined {
    return this.byState.get(`${entity}|${item}`)?.value as T | undefined;
  }

  states(item: string): { entity: string; ts: number; value: unknown }[] {
    const suffix = `|${item}`;
    const out: { entity: string; ts: number; value: unknown }[] = [];
    for (const [key, entry] of this.byState) {
      if (key.endsWith(suffix)) out.push({ entity: key.slice(0, -suffix.length), ts: entry.ts, value: entry.value });
    }
    return out;
  }

  events(kinds: string[], limit: number): ServiceEvent[] {
    const filtered = kinds.length > 0 ? this.recent.filter((event) => kinds.includes(event.kind)) : this.recent;
    return filtered.slice(0, limit);
  }

  history(stream: string): Sample[] {
    return this.historyByStream.get(stream) ?? [];
  }

  protected newestObservationTs(): number | null {
    let newest: number | null = null;
    const consider = (ts: number) => {
      if (newest === null || ts > newest) newest = ts;
    };
    for (const entities of this.byStream.values()) {
      for (const sample of entities.values()) consider(sample.ts);
    }
    for (const entry of this.byState.values()) consider(entry.ts);
    for (const event of this.recent) consider(event.ts);
    return newest;
  }
}
