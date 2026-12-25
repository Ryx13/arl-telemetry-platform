import type { DerivedMetric, OpgSnapshot, ServiceSnapshot } from '@arl/shared';
import type { DataView, SafeguardRegistry, ServiceModule } from '../../core/types';
import { serviceDescriptor } from '../registry';

/** Plant nameplate figures (spec section 1). */
const SOLAR_KWP = 1_200;
const INVERTER_MAX_KW = 1_000;
const BATTERY_KWH = 4_000;
const DIESEL_LITRES = 20_000;

/** Generators are refused below this fuel level (spec, Start Generator). */
const FUEL_START_MIN_PCT = 2;
/** Battery reserve bounds (spec, Set Battery Reserve). */
const RESERVE_MIN_PCT = 10;
const RESERVE_MAX_PCT = 80;

const PRIORITIES = new Set(['solar_first', 'battery_first', 'diesel_first']);

const ALLOWED = { allowed: true as const, reason: 'ok' };

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function bool(value: unknown): boolean {
  return value === true;
}

function round(value: number | null, digits = 1): number | null {
  if (value === null) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * On-demand Power Generation module.
 *
 * Solar array, battery bank and two diesel generators behind one plant: the
 * module derives the energy balance (who is covering the load, how long the
 * bank lasts, how much of the demand is unserved) and the generator and
 * reserve preconditions from the same view model the live and replay paths
 * share.
 */
export class OpgModule implements ServiceModule {
  readonly descriptor = serviceDescriptor('opg')!;

  snapshot(view: DataView): ServiceSnapshot {
    const global = view.sample('power', 'global')?.data ?? {};
    const solar = view.sample('power', 'solar')?.data ?? {};
    const batteries = view.sample('power', 'batteries')?.data ?? {};
    const diesel = view.sample('power', 'diesel')?.data ?? {};

    const totalGenerationW = num(global.total_generation_w);
    const totalLoadW = num(global.total_load_w);
    const solarOutputW = num(solar.power_output_w);
    const irradianceWm2 = num(solar.irradiance_wm2);
    const batteryPowerW = num(batteries.battery_power_w);
    const socPct = num(batteries.state_of_charge_pct);
    const reservePct = num(view.state('batteries', 'reserve_pct'));
    const fuelPct = num(diesel.fuel_level_pct);
    const generatorStatus = typeof diesel.generator_status === 'string' ? diesel.generator_status : 'off';

    // A hot panel and a dusty sky both show up as a shortfall against the
    // nameplate output the irradiance alone would allow.
    const expectedW = irradianceWm2 === null ? null : Math.min(irradianceWm2 / 1000, 1) * SOLAR_KWP * 1000;
    const performanceRatio =
      expectedW !== null && expectedW > 0 && solarOutputW !== null ? solarOutputW / expectedW : null;

    const loadCoverage = totalGenerationW !== null && totalLoadW !== null && totalLoadW > 0
      ? (Math.min(totalGenerationW, totalLoadW) / totalLoadW) * 100
      : null;
    const unservedW =
      totalGenerationW !== null && totalLoadW !== null ? Math.max(0, Math.round(totalLoadW - totalGenerationW)) : 0;
    const renewableShare =
      totalGenerationW !== null && totalGenerationW > 0 && solarOutputW !== null
        ? (Math.min(solarOutputW, totalGenerationW) / totalGenerationW) * 100
        : null;

    const usableKwh = socPct === null ? null : (BATTERY_KWH * Math.max(0, socPct - (reservePct ?? 0))) / 100;
    const autonomyHours =
      usableKwh !== null && totalLoadW !== null && totalLoadW > 0 ? usableKwh / (totalLoadW / 1000) : null;

    const snapshot: OpgSnapshot = {
      service: 'opg',
      mode: view.mode,
      ts: view.nowTs,
      generatedAt: Date.now(),
      online: bool(view.state('global', 'online')) || (view.stalenessS !== null && view.stalenessS < 600),
      lastSampleTs: view.samples('power').reduce<number | null>(
        (newest, sample) => (newest === null || sample.ts > newest ? sample.ts : newest),
        null,
      ),
      stalenessS: view.stalenessS,
      activeAlerts: view.activeAlertCount(),
      metrics: this.metrics({
        totalGenerationW,
        totalLoadW,
        supplyMode: String(global.supply_mode ?? '--'),
        socPct,
        reservePct,
        fuelPct,
        generatorStatus,
        performanceRatio,
        autonomyHours: round(autonomyHours),
        unservedW,
      }),
      supplyMode: String(global.supply_mode ?? '--'),
      totalGenerationW,
      totalLoadW,
      generationPriority: String(view.state('global', 'generation_priority') ?? 'solar_first'),
      loadShed: bool(view.state('global', 'load_shed')),
      solar: {
        enabled: view.state<boolean>('solar', 'enabled') !== false,
        outputW: solarOutputW,
        irradianceWm2,
        panelTemperatureK: num(solar.panel_temperature_k),
        inverterStatus: typeof solar.inverter_status === 'string' ? solar.inverter_status : '--',
        expectedW: round(expectedW),
        performanceRatio: round(performanceRatio, 3),
      },
      batteries: {
        socPct,
        powerW: batteryPowerW,
        temperatureK: num(batteries.battery_temperature_k),
        healthPct: num(batteries.battery_health_pct),
        reservePct,
        autonomyHours: round(autonomyHours),
      },
      diesel: {
        fuelPct,
        fuelLitres: fuelPct === null ? null : Math.round((fuelPct / 100) * DIESEL_LITRES),
        outputW: num(diesel.power_output_w),
        status: generatorStatus,
        runtimeH: num(diesel.runtime_h),
        hoursToEmpty: this.hoursToEmpty(fuelPct, num(diesel.power_output_w)),
        nextRefuelTs: null,
      },
      balance: {
        unservedW,
        renewableSharePct: round(renewableShare),
        loadCoveragePct: round(loadCoverage),
        batteryFlow: batteryPowerW === null || batteryPowerW === 0 ? 'idle' : batteryPowerW > 0 ? 'charging' : 'discharging',
      },
      refuels: this.refuels(view),
      recentEvents: this.recentEvents(view),
    };
    return snapshot;
  }

  /** Both generators together burn about 2.4 L per delivered kWh at full load. */
  private hoursToEmpty(fuelPct: number | null, outputW: number | null): number | null {
    if (fuelPct === null) return null;
    const litres = (fuelPct / 100) * DIESEL_LITRES;
    // Idle generators still burn: fall back to a nominal half-load rate.
    const loadKw = outputW !== null && outputW > 0 ? outputW / 1000 : 125;
    const litresPerHour = Math.max(loadKw * 0.24, 12);
    return round(litres / litresPerHour, 1);
  }

  private refuels(view: DataView): OpgSnapshot['refuels'] {
    return view.events(['refuel'], 10).map((event) => ({
      ts: event.ts,
      litres: num(event.payload.litres) ?? 0,
      fuelLevelPct: num(event.payload.fuel_level_pct),
    }));
  }

  private recentEvents(view: DataView): OpgSnapshot['recentEvents'] {
    return view.events(['alert'], 12).map((event) => ({
      ts: event.ts,
      kind: event.kind,
      summary:
        typeof event.payload.message === 'string'
          ? event.payload.message
          : `${String(event.payload.alert_key ?? 'alert')} ${String(event.payload.state ?? '')}`.trim(),
    }));
  }

  private metrics(state: {
    totalGenerationW: number | null;
    totalLoadW: number | null;
    supplyMode: string;
    socPct: number | null;
    reservePct: number | null;
    fuelPct: number | null;
    generatorStatus: string;
    performanceRatio: number | null;
    autonomyHours: number | null;
    unservedW: number;
  }): DerivedMetric[] {
    const reserve = state.reservePct ?? 20;
    const belowReserve = state.socPct !== null && state.socPct < reserve;
    return [
      {
        key: 'generation',
        label: 'Generation',
        value: state.totalGenerationW === null ? '--' : (state.totalGenerationW / 1000).toFixed(0),
        unit: 'kW',
        intent: state.unservedW > 0 ? 'warn' : 'good',
      },
      {
        key: 'load',
        label: 'Load',
        value: state.totalLoadW === null ? '--' : (state.totalLoadW / 1000).toFixed(0),
        unit: 'kW',
      },
      {
        key: 'mode',
        label: 'Supply mode',
        value: state.supplyMode,
        intent: state.supplyMode === 'diesel' ? 'warn' : state.supplyMode === 'mixed' ? 'neutral' : 'good',
      },
      {
        key: 'soc',
        label: 'Battery state of charge',
        value: state.socPct === null ? '--' : String(round(state.socPct)),
        unit: '%',
        intent: belowReserve ? 'bad' : state.socPct !== null && state.socPct < 50 ? 'warn' : 'good',
        hint: `Reserve floor ${reserve}%.`,
      },
      {
        key: 'autonomy',
        label: 'Autonomy above reserve',
        value: state.autonomyHours === null ? '--' : String(state.autonomyHours),
        unit: 'h',
        intent: state.autonomyHours !== null && state.autonomyHours < 2 ? 'bad' : 'neutral',
      },
      {
        key: 'fuel',
        label: 'Diesel fuel',
        value: state.fuelPct === null ? '--' : String(round(state.fuelPct)),
        unit: '%',
        intent: state.fuelPct !== null && state.fuelPct < 10 ? 'bad' : state.fuelPct !== null && state.fuelPct < 25 ? 'warn' : 'good',
      },
      {
        key: 'generator',
        label: 'Generators',
        value: state.generatorStatus,
        intent: state.generatorStatus === 'fault' ? 'bad' : state.generatorStatus === 'running' ? 'warn' : 'good',
      },
      {
        key: 'solar',
        label: 'Solar performance',
        value: state.performanceRatio === null ? '--' : String(round(state.performanceRatio * 100)),
        unit: '%',
        intent: state.performanceRatio !== null && state.performanceRatio < 0.6 ? 'warn' : 'good',
        hint: `Delivered against the ${SOLAR_KWP} kWp the irradiance allows (inverter limit ${INVERTER_MAX_KW} kW).`,
      },
    ];
  }

  // -------------------------------------------------------------------------
  // Safeguards (spec section 3)
  // -------------------------------------------------------------------------

  registerSafeguards(registry: SafeguardRegistry): void {
    const requireTrue = (value: unknown) =>
      value === true
        ? null
        : { allowed: false as const, reason: 'invalid_value', detail: 'This control takes true only.' };

    registry.add('start_generator', (context) => {
      const invalid = requireTrue(context.value);
      if (invalid) return invalid;
      const status = String(context.view.state('diesel', 'generator_status') ?? 'off');
      const data = context.view.sample('power', 'diesel')?.data ?? {};
      const live = typeof data.generator_status === 'string' ? data.generator_status : status;
      if (live === 'running') {
        return { allowed: false, reason: 'already_running', detail: 'The generators are already running.' };
      }
      if (live === 'starting') {
        return { allowed: false, reason: 'busy', detail: 'The generators are already starting.' };
      }
      const fuel = num(data.fuel_level_pct);
      if (fuel !== null && fuel < FUEL_START_MIN_PCT) {
        return {
          allowed: false,
          reason: 'low_fuel',
          detail: `Fuel is at ${round(fuel)}%; the generators need ${FUEL_START_MIN_PCT}% to start.`,
        };
      }
      return ALLOWED;
    });

    registry.add('stop_generator', (context) => {
      const invalid = requireTrue(context.value);
      if (invalid) return invalid;
      const data = context.view.sample('power', 'diesel')?.data ?? {};
      const live = typeof data.generator_status === 'string' ? data.generator_status : 'off';
      if (live !== 'running') {
        return { allowed: false, reason: 'not_running', detail: 'The generators are not running.' };
      }
      return ALLOWED;
    });

    registry.add('battery_reserve', (context) => {
      const value = num(context.value);
      if (value === null || value < RESERVE_MIN_PCT || value > RESERVE_MAX_PCT) {
        return {
          allowed: false,
          reason: 'invalid_value',
          detail: `The reserve is ${RESERVE_MIN_PCT} to ${RESERVE_MAX_PCT}%.`,
        };
      }
      return ALLOWED;
    });

    registry.add('generation_priority', (context) => {
      if (typeof context.value !== 'string' || !PRIORITIES.has(context.value)) {
        return {
          allowed: false,
          reason: 'invalid_value',
          detail: 'Priority is solar_first, battery_first or diesel_first.',
        };
      }
      return ALLOWED;
    });
    registry.add('load_shed', (context) => {
      if (typeof context.value !== 'boolean') {
        return { allowed: false as const, reason: 'invalid_value', detail: 'Load shedding takes true or false.' };
      }
      // Releasing the shed is always safe; only the act of shedding is guarded.
      if (!context.value) return ALLOWED;
      if (context.view.state<boolean>('global', 'load_shed') === true) {
        return { allowed: false as const, reason: 'already_shedding', detail: 'Non-critical load is already shed.' };
      }
      const load = num(context.view.sample('power', 'global')?.data.total_load_w);
      if (load !== null && load <= 0) {
        return { allowed: false as const, reason: 'no_load', detail: 'No load is being drawn, so there is nothing to shed.' };
      }
      return ALLOWED;
    });

    registry.add('enable_solar_array', (context) => {
      if (typeof context.value !== 'boolean') {
        return { allowed: false as const, reason: 'invalid_value', detail: 'The solar array takes true or false.' };
      }
      const enabled = context.view.state<boolean>('solar', 'enabled') !== false;
      if (enabled === context.value) {
        return {
          allowed: false as const,
          reason: context.value ? 'already_enabled' : 'already_disabled',
          detail: `The solar array is already ${context.value ? 'enabled' : 'disabled'}.`,
        };
      }
      const data = context.view.sample('power', 'solar')?.data ?? {};
      const inverter = typeof data.inverter_status === 'string' ? data.inverter_status.toLowerCase() : '';
      if (context.value && inverter.includes('fault')) {
        return {
          allowed: false as const,
          reason: 'inverter_fault',
          detail: 'The inverter is reporting a fault; clear it before re-enabling the array.',
        };
      }
      // Switching off the array while it is the only thing serving load, with the
      // bank already under its reserve, is a brownout on a timer.
      const mode = String(context.view.sample('power', 'global')?.data.supply_mode ?? '');
      const soc = num(context.view.sample('power', 'batteries')?.data.state_of_charge_pct);
      const reserve = num(context.view.state('batteries', 'reserve_pct'));
      if (!context.value && mode === 'solar' && soc !== null && reserve !== null && soc <= reserve) {
        return {
          allowed: false as const,
          reason: 'sole_source',
          detail: `Solar is the only source serving load and the bank is at ${round(soc)}% against a ${round(reserve)}% reserve.`,
        };
      }
      return ALLOWED;
    });
  }
}

export function createOpgModule(): OpgModule {
  return new OpgModule();
}
