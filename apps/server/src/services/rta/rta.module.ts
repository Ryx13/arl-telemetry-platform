import type {
  DerivedMetric,
  RtaDishView,
  RtaScanImage,
  RtaSnapshot,
  RtaSubarrayView,
  Sample,
  ServiceEvent,
  ServiceSnapshot,
} from '@arl/shared';
import type { DataView, SafeguardRegistry, ServiceModule } from '../../core/types';
import { serviceDescriptor } from '../registry';
import {
  ScanAccumulator,
  buildScanImage,
  scanMetaFromPayload,
  type ScanMeta,
} from './scanImage';

/** Sub-array scan states in which a scan is under way (spec section 2.2). */
const SCANNING_STATES = new Set(['running', 'paused']);

/** States cancel_scan may clear: the spec adds a scan that has not started yet. */
const CANCELLABLE_STATES = new Set(['running', 'paused', 'scheduled']);

/** Minimum dishes in service for a scan to start (spec, Start Scan). */
const MIN_DISHES_FOR_SCAN = 3;

/** `rta.availability.min_active` default, used when the ARL API has no limit. */
const MIN_ACTIVE_DISHES = 80;

/** How many scans keep a live image in memory. */
const IMAGE_HISTORY = 4;

/** How many scan lifecycle events the module remembers for the activity list. */
const SCAN_LOG = 60;

/** Temperature histogram bounds, kelvin. */
const TEMP_MIN_K = 275;
const TEMP_BUCKET_K = 5;
const TEMP_BUCKETS = 16;

const ALLOWED = { allowed: true as const, reason: 'ok' };

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function bool(value: unknown): boolean {
  return value === true;
}

function list(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** A target is either a catalogue id or an explicit position. */
function targetLabel(target: unknown): string {
  if (typeof target === 'string' && target.length > 0) return target;
  if (target && typeof target === 'object') {
    const ra = num((target as Record<string, unknown>).ra_rad);
    const dec = num((target as Record<string, unknown>).dec_rad);
    if (ra !== null && dec !== null) {
      return `RA ${((ra * 12) / Math.PI).toFixed(2)}h Dec ${((dec * 180) / Math.PI).toFixed(1)}°`;
    }
  }
  return 'no target';
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function round(value: number | null, digits = 1): number | null {
  if (value === null) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Radio Telescope Array module.
 *
 * Everything derived from RTA's six topic families lives here: the dish grid,
 * the sub-array scan state, the reconstructed scan image and the control
 * preconditions. The shell supplies ingestion, storage, transport and replay,
 * so this module only answers "what does the array look like at `view.nowTs`".
 */
export class RtaModule implements ServiceModule {
  readonly descriptor = serviceDescriptor('rta')!;

  /** Streams the module needs as history in replay, not just the newest value. */
  readonly historyStreams = ['scan'];

  /** Live image accumulators, newest scan last. */
  private readonly scans = new Map<string, ScanAccumulator>();

  /**
   * Scan lifecycle events seen live, newest first.
   *
   * The shell's own event ring is shared with everything else the service
   * publishes and a healthy array raises alerts far faster than it changes scan
   * state, so `started` would be pushed out within seconds. This module keeps
   * its own short history of the events it actually derives from.
   */
  private readonly scanLog: ServiceEvent[] = [];

  // -------------------------------------------------------------------------
  // Ingestion hooks
  // -------------------------------------------------------------------------

  onEvent(event: ServiceEvent): void {
    if (event.kind !== 'scan') return;
    const scanId = typeof event.payload.scan_id === 'string' ? event.payload.scan_id : null;
    if (!scanId) return;

    this.scanLog.unshift(event);
    if (this.scanLog.length > SCAN_LOG) this.scanLog.length = SCAN_LOG;

    // Only `started` carries the geometry; the other lifecycle events are read
    // back from the scan log when the snapshot is built.
    if (event.payload.event !== 'started') return;
    // Scan ids are reused once a scan is cancelled, so a start event always
    // means a fresh attempt: drop whatever the previous one accumulated.
    this.scans.delete(scanId);

    this.scans.set(scanId, new ScanAccumulator(scanMetaFromPayload(scanId, event.entity, event.payload, event.ts)));
    while (this.scans.size > IMAGE_HISTORY) {
      const oldest = this.scans.keys().next().value;
      if (oldest === undefined) break;
      this.scans.delete(oldest);
    }
  }

  onSamples(samples: Sample[]): void {
    for (const sample of samples) {
      if (sample.stream !== 'scan') continue;
      const scanId = typeof sample.data.scan_id === 'string' ? sample.data.scan_id : null;
      if (!scanId) continue;
      let accumulator = this.scans.get(scanId);
      if (!accumulator) {
        // The platform can boot into the middle of a scan (a restart, or a
        // reconnect after missing the start event): take the geometry from
        // the samples themselves so the image is not lost with the process.
        accumulator = new ScanAccumulator(scanMetaFromPayload(scanId, sample.entity, sample.data, sample.ts));
        this.scans.set(scanId, accumulator);
        while (this.scans.size > IMAGE_HISTORY) {
          const oldest = this.scans.keys().next().value;
          if (oldest === undefined) break;
          this.scans.delete(oldest);
        }
      }
      accumulator.add(sample);
    }
  }

  reset(): void {
    this.scans.clear();
    this.scanLog.length = 0;
  }

  /** Newest-first scan events, filtered to a kind of lifecycle transition. */
  private scanEvents(view: DataView, events?: string[]): ServiceEvent[] {
    if (view.mode === 'replay') {
      const stored = view.events(['scan'], SCAN_LOG);
      return events ? stored.filter((event) => events.includes(String(event.payload.event))) : stored;
    }
    return events ? this.scanLog.filter((event) => events.includes(String(event.payload.event))) : this.scanLog;
  }

  // -------------------------------------------------------------------------
  // View model
  // -------------------------------------------------------------------------

  snapshot(view: DataView): ServiceSnapshot {
    const normal = new Map(view.samples('normal').map((sample) => [sample.entity, sample]));
    const scanning = new Map(view.samples('scan').map((sample) => [sample.entity, sample]));

    const dishes = this.dishes(view, normal, scanning);
    const subarrays = this.subarrays(view, dishes);
    const image = this.image(view, subarrays);

    const faultCounts: Record<string, number> = {};
    for (const dish of dishes) {
      if (dish.faultCode === 'none') continue;
      faultCounts[dish.faultCode] = (faultCounts[dish.faultCode] ?? 0) + 1;
    }

    const activeDishes = num(view.state('global', 'active_dishes')) ?? dishes.filter((dish) => dish.status).length;
    const scanEvents = this.scanEvents(view);
    const temperatures = dishes
      .map((dish) => dish.temperatureK)
      .filter((value): value is number => value !== null);

    const snapshot: RtaSnapshot = {
      service: 'rta',
      mode: view.mode,
      ts: view.nowTs,
      generatedAt: Date.now(),
      online: bool(view.state('global', 'online')) || (view.stalenessS !== null && view.stalenessS < 300),
      lastSampleTs: dishes.reduce<number | null>(
        (newest, dish) => (dish.lastSeenTs !== null && (newest === null || dish.lastSeenTs > newest) ? dish.lastSeenTs : newest),
        null,
      ),
      stalenessS: view.stalenessS,
      activeAlerts: view.activeAlertCount(),
      metrics: this.metrics(dishes, subarrays, activeDishes, temperatures, image),
      dishes,
      subarrays,
      windStow: bool(view.state('global', 'wind_stow')),
      activeDishes,
      minActiveDishes: MIN_ACTIVE_DISHES,
      faultCounts,
      temperatureHistogram: this.temperatureHistogram(temperatures),
      observedTargets: this.observedTargets(scanEvents),
      image,
      recentScans: scanEvents.slice(0, 12).map((event) => {
        const scanId = typeof event.payload.scan_id === 'string' ? event.payload.scan_id : null;
        const owner = subarrays.find((candidate) => scanId !== null && candidate.scanId === scanId);
        return {
          scanId: scanId ?? '--',
          subarray: event.entity,
          event: typeof event.payload.event === 'string' ? event.payload.event : 'unknown',
          ts: event.ts,
          // The start event carries the position; a finish event repeats it.
          target: event.payload.target === undefined ? null : targetLabel(event.payload.target),
          progress: owner?.progress ?? (event.payload.event === 'completed' ? 1 : 0),
          reason: typeof event.payload.reason === 'string' ? event.payload.reason : null,
        };
      }),
    };
    return snapshot;
  }

  private dishes(
    view: DataView,
    normal: Map<string, Sample>,
    scanning: Map<string, Sample>,
  ): RtaDishView[] {
    return view.entities('dish').map((spec) => {
      const scan = scanning.get(spec.id);
      const latest = scan ?? normal.get(spec.id);
      const data = latest?.data ?? {};
      return {
        id: spec.id,
        row: Number(spec.row ?? 0),
        col: Number(spec.col ?? 0),
        lat: num(spec.lat),
        lon: num(spec.lon),
        status: bool(data.status),
        enabled: view.state<boolean>(spec.id, 'enabled') ?? true,
        stowed: bool(view.state(spec.id, 'stowed')),
        subarray: String(view.state(spec.id, 'subarray') ?? 'main'),
        temperatureK: num(data.temperature_k),
        powerW: num(data.power_w),
        systemTemperatureK: num(data.system_temperature_k),
        elevationRad: num(data.elevation_rad),
        azimuthRad: num(data.azimuth_rad),
        faultCode: typeof data.fault_code === 'string' ? data.fault_code : 'unknown',
        lastSeenTs: latest?.ts ?? null,
        scanProgress: num(data.scan_progress),
        scanId: typeof data.scan_id === 'string' ? data.scan_id : null,
        meanSnrDb: num(data.snr_db),
      };
    });
  }

  private subarrays(view: DataView, dishes: RtaDishView[]): RtaSubarrayView[] {
    return view.entities('subarray').map((spec) => {
      const members = list(view.state(spec.id, 'members'));
      const scanState = String(view.state(spec.id, 'scan_state') ?? 'idle');
      const scanId = view.state<string | null>(spec.id, 'scan_id') ?? null;
      const target = view.state<unknown>(spec.id, 'target') ?? null;
      const memberDishes = dishes.filter((dish) => members.includes(dish.id));
      const inScan = scanId ? memberDishes.filter((dish) => dish.scanId === scanId) : [];
      const accumulator = scanId ? this.scans.get(scanId) : undefined;
      const nextScan = num(view.state(spec.id, 'next_scan'));

      return {
        id: spec.id,
        members,
        scanState,
        scanId,
        target: typeof target === 'string' ? target : null,
        targetLabel: targetLabel(target),
        observationFrequencyHz: num(view.state(spec.id, 'observation_frequency')),
        nextScanTs: nextScan !== null && nextScan > 0 ? nextScan : null,
        progress: round(mean(inScan.map((dish) => dish.scanProgress ?? 0)), 3) ?? 0,
        samples: accumulator?.sampleCount ?? inScan.length,
        meanSnrDb: round(mean(inScan.map((dish) => dish.meanSnrDb).filter((value): value is number => value !== null))),
        expectedDurationS: accumulator?.meta.expectedDurationS ?? null,
        startedTs: accumulator?.meta.startedTs ?? null,
        imageCoveragePct: accumulator?.coveragePct ?? 0,
        gridSize: accumulator?.meta.gridSize ?? null,
        bandHz: accumulator?.meta.bandHz ?? num(view.state(spec.id, 'observation_frequency')),
      };
    });
  }

  /**
   * The image the operator should be looking at: the scan a sub-array is
   * running, else the newest scan this process has accumulated.
   */
  private image(view: DataView, subarrays: RtaSubarrayView[]): RtaScanImage | null {
    const running = subarrays.find(
      (subarray) => subarray.scanId && (subarray.scanState === 'running' || subarray.scanState === 'paused'),
    );
    const scanId =
      running?.scanId ??
      subarrays.map((subarray) => subarray.scanId).find((id): id is string => Boolean(id)) ??
      [...this.scans.keys()].pop() ??
      null;
    if (!scanId) return null;

    if (view.mode === 'replay') {
      // Replay rebuilds the image from stored rows so scrubbing shows the scan
      // as it stood at the cursor, not as it ended.
      const meta = this.scanMeta(view, scanId, running?.id ?? subarrays[0]?.id ?? 'main');
      return buildScanImage(meta, view.history?.('scan') ?? []);
    }

    return this.scans.get(scanId)?.image() ?? null;
  }

  /** Geometry for a scan: from its `started` event, else from the live record. */
  private scanMeta(view: DataView, scanId: string, subarray: string): ScanMeta {
    const live = this.scans.get(scanId)?.meta;
    if (live) return live;
    const started = view
      .events(['scan'], 200)
      .find((event) => event.payload.event === 'started' && event.payload.scan_id === scanId);
    if (started) return scanMetaFromPayload(scanId, started.entity, started.payload, started.ts);

    // Last resort: a scan whose start already fell out of the event ring.
    const target = view.state<Record<string, unknown>>(subarray, 'target');
    return {
      scanId,
      subarray,
      gridSize: 128,
      fovRad: (target && num(target.fov_rad)) ?? 0.02,
      bandHz: num(view.state(subarray, 'observation_frequency')),
      target: null,
      startedTs: view.nowTs,
      expectedDurationS: null,
    };
  }

  private metrics(
    dishes: RtaDishView[],
    subarrays: RtaSubarrayView[],
    activeDishes: number,
    temperatures: number[],
    image: RtaScanImage | null,
  ): DerivedMetric[] {
    const scanning = subarrays.filter((subarray) => SCANNING_STATES.has(subarray.scanState));
    const faults = dishes.filter((dish) => dish.faultCode !== 'none').length;
    const meanTemperature = round(mean(temperatures));
    const snr = round(mean(scanning.map((subarray) => subarray.meanSnrDb ?? 0)));

    return [
      {
        key: 'dishes',
        label: 'Dishes in service',
        value: `${activeDishes}/${dishes.length}`,
        intent: activeDishes >= MIN_ACTIVE_DISHES ? 'good' : activeDishes >= MIN_DISHES_FOR_SCAN ? 'warn' : 'bad',
        hint: `Availability alert below ${MIN_ACTIVE_DISHES} dishes`,
      },
      {
        key: 'faults',
        label: 'Faulted dishes',
        value: String(faults),
        intent: faults === 0 ? 'good' : faults > 10 ? 'bad' : 'warn',
      },
      {
        key: 'temperature',
        label: 'Mean dish temperature',
        value: meanTemperature === null ? '--' : String(meanTemperature),
        unit: 'K',
        intent: meanTemperature !== null && meanTemperature > 333 ? 'bad' : 'neutral',
      },
      {
        key: 'scan',
        label: 'Sub-arrays scanning',
        value: `${scanning.length}/${subarrays.length}`,
        intent: scanning.length > 0 ? 'good' : 'neutral',
      },
      {
        key: 'snr',
        label: 'Mean SNR (scanning)',
        value: snr === null ? '--' : String(snr),
        unit: 'dB',
        intent: snr !== null && snr < 6 ? 'warn' : 'neutral',
      },
      {
        key: 'image',
        label: 'Image coverage',
        value: image === null ? '--' : String(image.coveragePct),
        unit: '%',
        intent: image === null ? 'neutral' : image.coveragePct > 60 ? 'good' : 'warn',
        hint: image ? `${image.scanId} · ${image.samples} samples` : 'No scan image yet',
      },
    ];
  }

  private temperatureHistogram(temperatures: number[]): { bucket: string; count: number }[] {
    const buckets = Array.from({ length: TEMP_BUCKETS }, (_, index) => {
      const low = TEMP_MIN_K + index * TEMP_BUCKET_K;
      return { bucket: `${low}`, count: 0 };
    });
    for (const temperature of temperatures) {
      const index = Math.min(
        TEMP_BUCKETS - 1,
        Math.max(0, Math.floor((temperature - TEMP_MIN_K) / TEMP_BUCKET_K)),
      );
      buckets[index]!.count += 1;
    }
    return buckets;
  }

  /** Targets the array has scanned in this window, newest first. */
  private observedTargets(events: ServiceEvent[]): { target: string; scans: number; lastTs: number }[] {
    const byTarget = new Map<string, { target: string; scans: number; lastTs: number }>();
    for (const event of events) {
      if (event.payload.event !== 'started') continue;
      const label = targetLabel(event.payload.target);
      const existing = byTarget.get(label);
      if (existing) {
        existing.scans += 1;
        existing.lastTs = Math.max(existing.lastTs, event.ts);
      } else {
        byTarget.set(label, { target: label, scans: 1, lastTs: event.ts });
      }
    }
    return [...byTarget.values()].sort((left, right) => right.lastTs - left.lastTs).slice(0, 8);
  }

  // -------------------------------------------------------------------------
  // Controls
  // -------------------------------------------------------------------------

  /**
   * Preconditions checked before a command reaches the array. The service
   * enforces the same rules; checking here turns a 20 s timeout into an
   * immediate explanation, which is the difference between a usable control
   * panel and a frustrating one.
   */
  registerSafeguards(registry: SafeguardRegistry): void {
    const scanState = (view: DataView, entity: string): string => String(view.state(entity, 'scan_state') ?? 'idle');
    const scanning = (view: DataView, entity: string): boolean => SCANNING_STATES.has(scanState(view, entity));
    const windStowed = (view: DataView): boolean => bool(view.state('global', 'wind_stow'));
    const activeDishes = (view: DataView): number => num(view.state('global', 'active_dishes')) ?? 0;

    registry.add('start_scan', (context) => {
      // Start also resumes: the spec gives this one control both jobs, and a
      // paused scan keeps its target, so only a running one is in the way.
      if (scanState(context.view, context.entity) === 'running') {
        return { allowed: false, reason: 'precondition_failed', detail: 'A scan is already running; pause or cancel it first.' };
      }
      if (windStowed(context.view)) {
        return { allowed: false, reason: 'precondition_failed', detail: 'Wind stow is engaged: no scan may start.' };
      }
      if (activeDishes(context.view) < MIN_DISHES_FOR_SCAN) {
        return {
          allowed: false,
          reason: 'precondition_failed',
          detail: `Only ${activeDishes(context.view)} dishes are in service; a scan needs at least ${MIN_DISHES_FOR_SCAN}.`,
        };
      }
      if (context.view.state(context.entity, 'target') === null || context.view.state(context.entity, 'target') === undefined) {
        return { allowed: false, reason: 'precondition_failed', detail: 'Set a target for this sub-array before starting a scan.' };
      }
      return ALLOWED;
    });

    registry.add('pause_scan', (context) => {
      if (scanState(context.view, context.entity) !== 'running') {
        return { allowed: false, reason: 'precondition_failed', detail: 'Only a running scan can be paused.' };
      }
      return ALLOWED;
    });

    registry.add('cancel_scan', (context) => {
      if (!CANCELLABLE_STATES.has(scanState(context.view, context.entity))) {
        return { allowed: false, reason: 'precondition_failed', detail: 'No scan is running or queued on this sub-array.' };
      }
      return ALLOWED;
    });

    registry.add('schedule_scan', (context) => {
      if (scanning(context.view, context.entity)) {
        return { allowed: false, reason: 'precondition_failed', detail: 'Cancel the running scan before scheduling another.' };
      }
      const value = Number(context.value);
      if (Number.isFinite(value) && value !== 0 && value <= Date.now()) {
        return { allowed: false, reason: 'invalid_value', detail: 'The scheduled start must be in the future (or 0 to clear it).' };
      }
      return ALLOWED;
    });

    for (const [control, label] of [
      ['set_target', 'a target'],
      ['set_observation_frequency', 'an observation frequency'],
    ] as const) {
      registry.add(control, (context) => {
        if (scanning(context.view, context.entity)) {
          return { allowed: false, reason: 'precondition_failed', detail: `Cannot change ${label} while the sub-array is scanning.` };
        }
        return ALLOWED;
      });
    }

    registry.add('assign_subarray', (context) => {
      const view = context.view;
      const subarray = String(view.state(context.entity, 'subarray') ?? 'main');
      if (scanning(view, subarray)) {
        return { allowed: false, reason: 'precondition_failed', detail: 'The dish is scanning; stop the scan before moving it.' };
      }
      const name = String(context.value ?? '');
      const existing = new Set([...view.entities('subarray').map((entity) => entity.id), ...view.states('subarray').map((entry) => entry.entity)]);
      if (!existing.has(name) && existing.size >= 4) {
        return { allowed: false, reason: 'precondition_failed', detail: 'The array already has four sub-arrays (limit_reached).' };
      }
      return ALLOWED;
    });

    for (const control of ['adjust_azimuth', 'adjust_elevation']) {
      registry.add(control, (context) => {
        const view = context.view;
        if (bool(view.state(context.entity, 'stowed'))) {
          return { allowed: false, reason: 'precondition_failed', detail: 'The dish is stowed; release it before slewing.' };
        }
        const subarray = String(view.state(context.entity, 'subarray') ?? 'main');
        if (scanning(view, subarray)) {
          return { allowed: false, reason: 'precondition_failed', detail: 'The dish is scanning; a slew would interrupt the scan.' };
        }
        return ALLOWED;
      });
    }

    registry.add('stow_dish', (context) => {
      if (context.value === true && windStowed(context.view)) {
        return { allowed: false, reason: 'precondition_failed', detail: 'Wind stow is already engaged by the array.' };
      }
      return ALLOWED;
    });

    // Availability is a researcher limit, not a constant: disabling dishes is
    // how an operator starts a maintenance round, and the array must not fall
    // below the floor the researcher set for the night's run.
    registry.add('enable_dish', (context) => {
      if (context.value !== false) return ALLOWED;
      const limit = context.limits.get('availability.min_active') ?? MIN_ACTIVE_DISHES;
      const inService = activeDishes(context.view);
      if (inService - 1 < limit) {
        return {
          allowed: false,
          reason: 'precondition_failed',
          detail: `Disabling this dish would leave ${inService - 1} in service, below the availability limit of ${limit}.`,
        };
      }
      return ALLOWED;
    });

    registry.add('request_recalibration', (context) => {
      const subarray = String(context.view.state(context.entity, 'subarray') ?? 'main');
      if (scanning(context.view, subarray)) {
        return { allowed: false, reason: 'precondition_failed', detail: 'Recalibration cannot run while the dish is scanning.' };
      }
      return ALLOWED;
    });
  }
}

export function createRtaModule(): RtaModule {
  return new RtaModule();
}
