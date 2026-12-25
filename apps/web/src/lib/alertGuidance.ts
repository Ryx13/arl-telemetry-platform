import type { PlatformAlert } from '@arl/shared';

/**
 * What the operator should do about a condition.
 *
 * An alert that says "dish_scan failed" makes the operator invent the next
 * step; the console's job is to name it. The control names here are the ones
 * the service modules actually accept, so "open controls" lands next to the
 * lever that fixes the condition rather than at the top of the page.
 */
export interface AlertGuidance {
  /** The next step, in operator language. */
  step: string;
  /** Control that can change the condition, when the service has one. */
  control?: string;
}

const BY_TYPE: Record<string, AlertGuidance> = {
  // RTA
  dish_scan: {
    step: 'Take the dish out of the scan set until it tracks again; two failed scans in a row is a maintenance visit.',
    control: 'enable_dish',
  },
  dish_calibration: {
    step: 'Request a recalibration in the next idle window; if the drift survives it, park the dish.',
    control: 'request_recalibration',
  },
  dish_temperature_high: {
    step: 'Stow the dish away from the sun and watch it fall; sustained heat risks the encoders.',
    control: 'stow_dish',
  },
  availability: {
    step: 'Bring dishes back into the scan set, or record why the array is running reduced.',
    control: 'enable_dish',
  },
  scan_failed: {
    step: 'Check the sub-array state and the last command’s ack, then restart the scan once the cause is clear.',
    control: 'start_scan',
  },

  // LWM
  high_wind: {
    step: 'Stow the array and hold technician visits until the gust drops; a recalibration is refused above the limit.',
    control: 'request_recalibration',
  },
  pan_evaporation_high: {
    step: 'Refill the pan, then record the refill so the evaporation rate stays continuous.',
    control: 'refill_pan',
  },
  verification_probe: {
    step: 'Compare the probe against the reference gauge; recalibrate the station if it is outside tolerance.',
    control: 'request_recalibration',
  },
  soiling_high: {
    step: 'Clean the reference cell, then re-read the soiling ratio against the clean irradiance.',
    control: 'clean_reference_cell',
  },
  sensor_stale: {
    step: 'Restart that station’s feed; if it stays silent, the station is offline for the period and the regional field excludes it.',
    control: 'enable_site',
  },
  manual_probe: {
    step: 'Log the manual reading against the station so the automatic record stays reconcilable.',
  },

  // OPG
  backup_active: {
    step: 'Watch the reserve: if diesel or battery keeps falling, shed non-critical load or stop the generator.',
    control: 'load_shed',
  },
  reserve_low: {
    step: 'Raise the reserve only with a named reason; otherwise shed load until the battery recovers.',
    control: 'battery_reserve',
  },
  autonomy_low: {
    step: 'Prefer renewables and shed non-critical load to extend autonomy past the next refuel.',
    control: 'load_shed',
  },
  fuel_low: {
    step: 'Schedule a refuel before the generator is needed again; a dry tank removes the second chance.',
  },
  generator_failed: {
    step: 'Start the generator from the console; the ack says why it was refused if it will not start.',
    control: 'start_generator',
  },
};

/** Guidance for one alert: a specific rule, or an honest generic next step. */
export function guidanceFor(alert: PlatformAlert): AlertGuidance {
  const specific = BY_TYPE[alert.type];
  if (specific) return specific;
  const limit =
    alert.limit === null || alert.limit === undefined
      ? ''
      : ` against its limit of ${alert.limit}${alert.unit ?? ''}`;
  return {
    step: `Check ${alert.entity}${limit}, decide whether the condition is acceptable, and record what you did in the resolve note.`,
  };
}
