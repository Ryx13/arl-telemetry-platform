import type { Sample, StateChange } from '@arl/shared';

/**
 * In-memory "newest value" index for one service.
 *
 * Keeping the latest sample per (stream, entity) and the latest retained state
 * in memory means a dashboard snapshot never touches SQLite on the hot path,
 * even at 90 messages/s. History still goes to the database in batches.
 */
export class LiveIndex {
  private readonly streams = new Map<string, Map<string, Sample>>();
  private readonly states = new Map<string, { ts: number; value: unknown }>();
  private lastSampleTs: number | null = null;
  private lastStateTs: number | null = null;
  private sampleCount = 0;

  applySamples(samples: Sample[]): void {
    for (const sample of samples) {
      let entities = this.streams.get(sample.stream);
      if (!entities) {
        entities = new Map<string, Sample>();
        this.streams.set(sample.stream, entities);
      }
      const existing = entities.get(sample.entity);
      // Backfilled samples arrive late with their original ts; never let one
      // overwrite a newer live reading.
      if (!existing || sample.ts >= existing.ts) {
        entities.set(sample.entity, sample);
      }
      if (this.lastSampleTs === null || sample.ts > this.lastSampleTs) {
        this.lastSampleTs = sample.ts;
      }
      this.sampleCount += 1;
    }
  }

  applyStates(changes: StateChange[]): void {
    for (const change of changes) {
      const key = `${change.entity}|${change.item}`;
      // Last arrival wins, the same rule the states table uses. A service
      // re-asserts its retained state on reconnect (carrying the timestamp of
      // when that value was set, not of the republish), so preferring the
      // newest `ts` would keep a stale value the service has already replaced
      // -- and the live view would then disagree with the database.
      this.states.set(key, { ts: change.ts, value: change.value });
      if (this.lastStateTs === null || change.ts > this.lastStateTs) {
        this.lastStateTs = change.ts;
      }
    }
  }

  sample(stream: string, entity: string): Sample | undefined {
    return this.streams.get(stream)?.get(entity);
  }

  samples(stream: string): Sample[] {
    return [...(this.streams.get(stream)?.values() ?? [])];
  }

  streamNames(): string[] {
    return [...this.streams.keys()];
  }

  state(entity: string, item: string): unknown {
    return this.states.get(`${entity}|${item}`)?.value;
  }

  stateEntries(item: string): { entity: string; ts: number; value: unknown }[] {
    const suffix = `|${item}`;
    const out: { entity: string; ts: number; value: unknown }[] = [];
    for (const [key, entry] of this.states) {
      if (!key.endsWith(suffix)) continue;
      out.push({ entity: key.slice(0, -suffix.length), ts: entry.ts, value: entry.value });
    }
    return out;
  }

  get latestTs(): number | null {
    return this.lastSampleTs;
  }

  /**
   * Newest timestamp of any observation. RTA telemetry is only published every
   * 120 s, so freshness must also count retained state: a service that just
   * announced its state is alive even before its first sample of the cycle.
   */
  get newestTs(): number | null {
    if (this.lastSampleTs === null) return this.lastStateTs;
    if (this.lastStateTs === null) return this.lastSampleTs;
    return Math.max(this.lastSampleTs, this.lastStateTs);
  }

  get totalSamples(): number {
    return this.sampleCount;
  }

  reset(): void {
    this.streams.clear();
    this.states.clear();
    this.lastSampleTs = null;
    this.lastStateTs = null;
    this.sampleCount = 0;
  }
}
