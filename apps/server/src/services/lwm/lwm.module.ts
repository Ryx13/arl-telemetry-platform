import type {
  DerivedMetric,
  LwmSiteView,
  LwmSnapshot,
  Sample,
  ServiceEvent,
  ServiceSnapshot,
} from '@arl/shared';
import type { DataView, SafeguardRegistry, ServiceModule } from '../../core/types';
import { serviceDescriptor } from '../registry';

/** Sample interval bounds and step (spec, Set Sample Interval). */
const INTERVAL_MIN_S = 10;
const INTERVAL_MAX_S = 3600;
const INTERVAL_STEP_S = 10;

/** A site is offline once three of its samples are missing (spec, Site Offline). */
const MISSED_SAMPLES = 3;

/** High Wind warning default, m/s: recalibration is refused above it. */
const HIGH_WIND_WARN_MS = 15;

/** Lightning Proximity default, km: technician visits wait for it to clear. */
const LIGHTNING_MAX_KM = 10;

/** Pan refill is not needed above this level (spec, Refill Pan). */
const PAN_REFILL_LIMIT_MM = 195;

/** Pan capacity and the daily rota top-up level, for the empty estimate. */
const PAN_FULL_MM = 205;

/** How much weather history the module keeps for the last-hour rain total. */
const WEATHER_LOG = 1800;

const ALLOWED = { allowed: true as const, reason: 'ok' };

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function bool(value: unknown): boolean {
  return value === true;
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

function spread(values: number[]): number | null {
  if (values.length < 2) return null;
  return Math.max(...values) - Math.min(...values);
}

/**
 * Local Weather Monitoring module.
 *
 * Five weather stations around the array, three of them carrying an extra
 * instrument (sonic anemometer, soiling station, evaporation pan), plus the
 * service-wide lightning summary. The module derives station health, the
 * regional field and the technician-visit preconditions from the same
 * `DataView` in live and replay mode.
 */
export class LwmModule implements ServiceModule {
  readonly descriptor = serviceDescriptor('lwm')!;

  /** Weather samples inside the last hour, for the rain total. */
  private readonly weatherLog: Sample[] = [];

  /** Lightning strikes seen live, newest first (the event ring is shared). */
  private readonly strikeLog: ServiceEvent[] = [];

  onSamples(samples: Sample[]): void {
    for (const sample of samples) {
      if (sample.stream !== 'weather') continue;
      this.weatherLog.push(sample);
      if (this.weatherLog.length > WEATHER_LOG) this.weatherLog.splice(0, this.weatherLog.length - WEATHER_LOG);
    }
  }

  onEvent(event: ServiceEvent): void {
    if (event.kind !== 'lightning') return;
    this.strikeLog.unshift(event);
    if (this.strikeLog.length > 200) this.strikeLog.length = 200;
  }

  reset(): void {
    this.weatherLog.length = 0;
    this.strikeLog.length = 0;
  }

  // -------------------------------------------------------------------------
  // View model
  // -------------------------------------------------------------------------

  snapshot(view: DataView): ServiceSnapshot {
    const weather = new Map(view.samples('weather').map((sample) => [sample.entity, sample]));
    const sonic = new Map(view.samples('sonic').map((sample) => [sample.entity, sample]));
    const soiling = new Map(view.samples('soiling').map((sample) => [sample.entity, sample]));
    const pan = new Map(view.samples('pan').map((sample) => [sample.entity, sample]));
    const lightningSample = view.sample('lightning', 'global') ?? view.samples('lightning')[0];

    const siteEntities = view.entities('site');
    const sites = siteEntities.map((entity) =>
      this.siteView(view, entity.id, entity.lat ?? null, entity.lon ?? null, weather, sonic, soiling, pan),
    );

    const reporting = sites.filter((site) => site.lastSeenTs !== null && !site.stale);
    const rainfall = this.weatherHistory(view);
    const rainLastHour = round(
      rainfall
        .filter((sample) => sample.ts >= view.nowTs - 3_600_000)
        .reduce((total, sample) => total + (num(sample.data.rainfall_mm) ?? 0), 0),
      1,
    );
    const temperatures = reporting.map((site) => site.temperatureK).filter((value): value is number => value !== null);
    const pressures = reporting.map((site) => site.pressureHpa).filter((value): value is number => value !== null);
    const winds = reporting.map((site) => site.windSpeedMs).filter((value): value is number => value !== null);
    const gusts = reporting.map((site) => site.windGustMs).filter((value): value is number => value !== null);

    const coldest = reporting
      .filter((site) => site.temperatureK !== null)
      .sort((a, b) => (a.temperatureK ?? 0) - (b.temperatureK ?? 0))[0];
    const warmest = [...reporting]
      .filter((site) => site.temperatureK !== null)
      .sort((a, b) => (b.temperatureK ?? 0) - (a.temperatureK ?? 0))[0];
    const wettest = [...reporting]
      .filter((site) => site.rainfallMm !== null)
      .sort((a, b) => (b.rainfallMm ?? 0) - (a.rainfallMm ?? 0))[0];

    const soilingSite = sites.find((site) => site.id === 'lwm-4') ?? null;
    const panSite = sites.find((site) => site.id === 'lwm-5') ?? null;
    const panRatePerDay =
      panSite && panSite.evaporationMm !== null && panSite.sampleIntervalS
        ? panSite.evaporationMm * (86_400 / panSite.sampleIntervalS)
        : null;

    const activeSites = view.state<number>('global', 'active_sites') ?? reporting.filter((site) => site.enabled).length;
    const nearestStrikeKm = num(view.state('global', 'nearest_strike_km')) ?? num(lightningSample?.data.nearest_strike_km);
    const strikesLastMin = num(view.state('global', 'strikes_last_min')) ?? num(lightningSample?.data.strikes_last_min) ?? 0;

    const snapshot: LwmSnapshot = {
      service: 'lwm',
      mode: view.mode,
      ts: view.nowTs,
      generatedAt: Date.now(),
      online: bool(view.state('global', 'online')) || (view.stalenessS !== null && view.stalenessS < 600),
      lastSampleTs: sites.reduce<number | null>(
        (newest, site) => (site.lastSeenTs !== null && (newest === null || site.lastSeenTs > newest) ? site.lastSeenTs : newest),
        null,
      ),
      stalenessS: view.stalenessS,
      activeAlerts: view.activeAlertCount(),
      metrics: this.metrics(sites, reporting.length, rainLastHour, nearestStrikeKm),
      sites,
      activeSites,
      nearestStrikeKm,
      strikesLastMin,
      regional: {
        temperatureMeanK: round(mean(temperatures)),
        pressureMeanHpa: round(mean(pressures)),
        pressureSpreadHpa: round(spread(pressures)),
        rainLastHourMm: rainLastHour ?? 0,
        windMeanMs: round(mean(winds)),
        gustMaxMs: round(gusts.length > 0 ? Math.max(...gusts) : null),
        coldestSite: coldest?.id ?? null,
        warmestSite: warmest?.id ?? null,
        wettestSite: wettest && (wettest.rainfallMm ?? 0) > 0 ? wettest.id : null,
      },
      map: this.map(sites),
      soiling: soilingSite
        ? {
            siteId: soilingSite.id,
            ratio: soilingSite.soilingRatio,
            cleanReference: soilingSite.referenceIrradianceWm2,
            lossPct: soilingSite.soilingRatio === null ? null : round((1 - soilingSite.soilingRatio) * 100),
            lastCleaningTs: num(view.state(soilingSite.id, 'last_cleaning')),
          }
        : null,
      pan: panSite
        ? {
            siteId: panSite.id,
            levelMm: panSite.panLevelMm,
            evaporationMm: panSite.evaporationMm,
            lastRefillTs: num(view.state(panSite.id, 'last_refill')),
            daysToEmpty:
              panSite.panLevelMm === null || panRatePerDay === null || panRatePerDay <= 0
                ? null
                : round((PAN_FULL_MM - panSite.panLevelMm) / panRatePerDay, 1),
          }
        : null,
      lightning: this.lightning(view),
      recentEvents: this.recentEvents(view),
    };
    return snapshot;
  }

  private siteView(
    view: DataView,
    id: string,
    entityLat: number | null,
    entityLon: number | null,
    weather: Map<string, Sample>,
    sonic: Map<string, Sample>,
    soiling: Map<string, Sample>,
    pan: Map<string, Sample>,
  ): LwmSiteView {
    const latest = weather.get(id);
    const data = latest?.data ?? {};
    const interval = num(view.state(id, 'sample_interval_s'));
    // A disabled site publishes nothing and does not count as offline, so only
    // an enabled one is judged against the missed-sample window.
    const enabled = view.state<boolean>(id, 'enabled') !== false;
    const stale =
      latest !== undefined && enabled && view.nowTs - latest.ts > (interval ?? 60) * MISSED_SAMPLES * 1000;
    const sonicData = sonic.get(id)?.data ?? {};
    const soilingData = soiling.get(id)?.data ?? {};
    const panData = pan.get(id)?.data ?? {};

    return {
      id,
      lat: entityLat ?? num((view.state(id, 'position') as Record<string, unknown> | undefined)?.lat),
      lon: entityLon ?? num((view.state(id, 'position') as Record<string, unknown> | undefined)?.lon),
      enabled,
      sampleIntervalS: interval,
      lastCalibrationTs: num(view.state(id, 'last_calibration')),
      lastSeenTs: latest?.ts ?? null,
      stale: stale || (latest === undefined && enabled),
      status: typeof data.status === 'boolean' ? data.status : null,
      temperatureK: num(data.temperature_k),
      humidityPct: num(data.humidity_pct),
      pressureHpa: num(data.pressure_hpa),
      windSpeedMs: num(data.wind_speed_ms),
      windGustMs: num(data.wind_gust_ms),
      windDirectionRad: num(data.wind_direction_rad),
      rainfallMm: num(data.rainfall_mm),
      irradianceWm2: num(data.irradiance_wm2),
      batteryV: num(data.battery_v),
      lightningStrikes: num(data.lightning_strikes),
      backfill: latest?.backfill === true || bool(data.backfill),
      soilingRatio: num(soilingData.soiling_ratio),
      referenceIrradianceWm2: num(soilingData.reference_irradiance_wm2),
      exposedIrradianceWm2: num(soilingData.exposed_irradiance_wm2),
      panLevelMm: num(panData.pan_level_mm),
      evaporationMm: num(panData.evaporation_mm),
      turbulenceIntensity: num(sonicData.turbulence_intensity),
      sonicTemperatureK: num(sonicData.sonic_temperature_k),
      windUMs: num(sonicData.wind_u_ms),
      windVMs: num(sonicData.wind_v_ms),
      windWMs: num(sonicData.wind_w_ms),
      gustFactor: num(sonicData.gust_factor),
      directionStdRad: num(sonicData.direction_std_rad),
    };
  }

  private weatherHistory(view: DataView): Sample[] {
    return view.history?.('weather') ?? this.weatherLog;
  }

  private map(sites: LwmSiteView[]): LwmSnapshot['map'] {
    const located = sites.filter((site) => site.lat !== null && site.lon !== null);
    const lats = located.map((site) => site.lat as number);
    const lons = located.map((site) => site.lon as number);
    // A little air around the stations keeps the markers off the frame edge.
    const padLat = Math.max(0.002, (Math.max(...lats) - Math.min(...lats)) * 0.18 || 0.002);
    const padLon = Math.max(0.002, (Math.max(...lons) - Math.min(...lons)) * 0.18 || 0.002);
    return {
      bounds: {
        minLat: Math.min(...lats) - padLat,
        maxLat: Math.max(...lats) + padLat,
        minLon: Math.min(...lons) - padLon,
        maxLon: Math.max(...lons) + padLon,
      },
      nodes: located.map((site) => ({
        id: site.id,
        lat: site.lat as number,
        lon: site.lon as number,
        value: site.pressureHpa,
      })),
      metric: 'pressure_hpa',
    };
  }

  private lightning(view: DataView): LwmSnapshot['lightning'] {
    const events =
      view.mode === 'replay' ? view.events(['lightning'], 40) : this.strikeLog.slice(0, 40);
    return events.map((event) => ({
      ts: event.ts,
      distanceKm: num(event.payload.distance_km) ?? 0,
      bearingRad: num(event.payload.bearing_rad) ?? 0,
      detectedBy: Array.isArray(event.payload.detected_by)
        ? event.payload.detected_by.filter((id): id is string => typeof id === 'string')
        : [],
    }));
  }

  private recentEvents(view: DataView): LwmSnapshot['recentEvents'] {
    return view.events(['alert'], 14).map((event) => ({
      ts: event.ts,
      kind: event.kind,
      summary:
        typeof event.payload.message === 'string'
          ? event.payload.message
          : `${String(event.payload.alert_key ?? 'alert')} ${String(event.payload.state ?? '')}`.trim(),
    }));
  }

  private metrics(
    sites: LwmSiteView[],
    reporting: number,
    rainLastHour: number | null,
    nearestStrikeKm: number | null,
  ): DerivedMetric[] {
    const batteries = sites.map((site) => site.batteryV).filter((value): value is number => value !== null);
    const gusts = sites.map((site) => site.windGustMs).filter((value): value is number => value !== null);
    const soiling = sites.find((site) => site.id === 'lwm-4')?.soilingRatio ?? null;
    const panLevel = sites.find((site) => site.id === 'lwm-5')?.panLevelMm ?? null;
    const minBattery = batteries.length > 0 ? Math.min(...batteries) : null;

    return [
      {
        key: 'sites',
        label: 'Sites reporting',
        value: `${reporting}/${sites.length}`,
        intent: reporting === sites.length ? 'good' : reporting > 0 ? 'warn' : 'bad',
        hint: 'Enabled sites that have published inside three sample intervals.',
      },
      {
        key: 'wind',
        label: 'Peak gust',
        value: gusts.length > 0 ? String(round(Math.max(...gusts)) ?? '--') : '--',
        unit: 'm/s',
        intent: gusts.length > 0 && Math.max(...gusts) >= HIGH_WIND_WARN_MS ? 'warn' : 'good',
        hint: 'Highest gust across the reporting sites in their latest sample.',
      },
      {
        key: 'rain',
        label: 'Rain, last hour',
        value: String(rainLastHour ?? 0),
        unit: 'mm',
        intent: (rainLastHour ?? 0) >= 10 ? 'warn' : 'neutral',
      },
      {
        key: 'battery',
        label: 'Lowest battery',
        value: minBattery === null ? '--' : String(round(minBattery, 2)),
        unit: 'V',
        intent: minBattery === null ? 'neutral' : minBattery < 11.5 ? 'bad' : minBattery < 12 ? 'warn' : 'good',
      },
      {
        key: 'soiling',
        label: 'Soiling ratio',
        value: soiling === null ? '--' : String(round(soiling, 3)),
        intent: soiling === null ? 'neutral' : soiling < 0.95 ? 'warn' : 'good',
        hint: 'Exposed cell against the clean reference cell at lwm-4.',
      },
      {
        key: 'pan',
        label: 'Pan level',
        value: panLevel === null ? '--' : String(round(panLevel)),
        unit: 'mm',
        intent: panLevel === null ? 'neutral' : panLevel < 175 || panLevel > 230 ? 'warn' : 'good',
      },
      {
        key: 'strike',
        label: 'Nearest strike',
        value: nearestStrikeKm === null ? '--' : String(round(nearestStrikeKm)),
        unit: 'km',
        intent: nearestStrikeKm === null ? 'neutral' : nearestStrikeKm <= LIGHTNING_MAX_KM ? 'bad' : 'good',
      },
    ];
  }

  // -------------------------------------------------------------------------
  // Safeguards (spec section 3)
  // -------------------------------------------------------------------------

  registerSafeguards(registry: SafeguardRegistry): void {
    /** Lightning Proximity: strikes close enough to stop a technician visit. */
    const lightningClose = (view: DataView, maxKm: number): boolean => {
      const nearest =
        num(view.state('global', 'nearest_strike_km')) ??
        num(view.samples('lightning')[0]?.data.nearest_strike_km);
      if (nearest !== null && nearest <= maxKm) return true;
      const recent = view.events(['lightning'], 1)[0];
      return recent !== undefined && view.nowTs - recent.ts < 30 * 60_000;
    };

    const latest = (view: DataView, entity: string, stream: string): Record<string, unknown> =>
      view.sample(stream, entity)?.data ?? {};

    const requireTrue = (value: unknown) =>
      value === true
        ? null
        : { allowed: false as const, reason: 'invalid_value', detail: 'This control takes true only.' };

    registry.add('sample_interval', (context) => {
      const value = num(context.value);
      if (value === null || value < INTERVAL_MIN_S || value > INTERVAL_MAX_S) {
        return {
          allowed: false,
          reason: 'invalid_value',
          detail: `The sample interval is ${INTERVAL_MIN_S} to ${INTERVAL_MAX_S} s.`,
        };
      }
      if (value % INTERVAL_STEP_S !== 0) {
        return { allowed: false, reason: 'invalid_value', detail: `The interval is a multiple of ${INTERVAL_STEP_S} s.` };
      }
      return ALLOWED;
    });

    registry.add('request_recalibration', (context) => {
      const invalid = requireTrue(context.value);
      if (invalid) return invalid;
      const maxGust = context.limits.get('high_wind.warn_ms') ?? HIGH_WIND_WARN_MS;
      const gust = num(latest(context.view, context.entity, 'weather').wind_gust_ms);
      if (gust !== null && gust > maxGust) {
        return {
          allowed: false,
          reason: 'sensor_disturbed',
          detail: `The gust is ${round(gust)} m/s: too windy to recalibrate (limit ${maxGust} m/s).`,
        };
      }
      const backfilling = context.view.sample('weather', context.entity)?.backfill === true;
      if (backfilling) {
        return {
          allowed: false,
          reason: 'backfill_in_progress',
          detail: 'The site is replaying buffered samples; recalibrate once it has caught up.',
        };
      }
      return ALLOWED;
    });

    // Technician visits: one long-running command per site, none in a storm.
    const visit = (entity: string | null) => (context: Parameters<Parameters<SafeguardRegistry['add']>[1]>[0]) => {
      const invalid = requireTrue(context.value);
      if (invalid) return invalid;
      if (entity !== null && context.entity !== entity) {
        return { allowed: false, reason: 'unknown_target', detail: `This control applies to ${entity} only.` };
      }
      const maxKm = context.limits.get('lightning.max_km') ?? LIGHTNING_MAX_KM;
      if (lightningClose(context.view, maxKm)) {
        return {
          allowed: false,
          reason: 'lightning_proximity',
          detail: `Lightning is within ${maxKm} km; a technician visit has to wait until it clears.`,
        };
      }
      return ALLOWED;
    };

    registry.add('service_anemometer', visit(null));
    registry.add('clean_reference_cell', visit('lwm-4'));

    registry.add('refill_pan', (context) => {
      const invalid = requireTrue(context.value);
      if (invalid) return invalid;
      if (context.entity !== 'lwm-5') {
        return { allowed: false, reason: 'unknown_target', detail: 'This control applies to lwm-5 only.' };
      }
      const maxKm = context.limits.get('lightning.max_km') ?? LIGHTNING_MAX_KM;
      if (lightningClose(context.view, maxKm)) {
        return {
          allowed: false,
          reason: 'lightning_proximity',
          detail: `Lightning is within ${maxKm} km; a technician visit has to wait until it clears.`,
        };
      }
      const level = num(latest(context.view, context.entity, 'pan').pan_level_mm);
      if (level !== null && level > PAN_REFILL_LIMIT_MM) {
        return {
          allowed: false,
          reason: 'not_needed',
          detail: `The pan is at ${round(level)} mm; it is only refilled below ${PAN_REFILL_LIMIT_MM} mm.`,
        };
      }
      return ALLOWED;
    });
  }
}

export function createLwmModule(): LwmModule {
  return new LwmModule();
}
