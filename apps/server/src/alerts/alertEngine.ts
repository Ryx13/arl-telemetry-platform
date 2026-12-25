import type { AlertSeverity, PlatformAlert, ServiceAlertEvent, ServiceEvent } from '@arl/shared';
import type { Logger } from '../logger';
import type { AlertStore } from './alertStore';

const SEVERITIES: AlertSeverity[] = ['info', 'warning', 'critical'];

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Turns the services' alert *events* into platform *alerts*.
 *
 * Services only ever report a condition (`raised`/`cleared`) under a stable
 * `alert_id`. The platform keeps its own lifecycle on top (acknowledge /
 * resolve with a researcher and a cause), so this class is the single seam
 * between "the dish is too hot" and "an operator signed it off".
 */
export class AlertEngine {
  constructor(
    private readonly store: AlertStore,
    private readonly logger: Logger,
    private readonly onChange: (alert: PlatformAlert) => void,
  ) {}

  /** Handles any service event; non-alert events are ignored. */
  handle(event: ServiceEvent): PlatformAlert | null {
    if (event.kind !== 'alert') return null;
    const payload = event.payload as unknown as ServiceAlertEvent;
    const alertId = typeof payload.alert_id === 'string' ? payload.alert_id : null;
    if (!alertId) {
      this.logger.warn('alert event without alert_id', { service: event.service, entity: event.entity });
      return null;
    }

    const severity: AlertSeverity = SEVERITIES.includes(payload.severity) ? payload.severity : 'warning';
    const ts = Number.isFinite(payload.ts) ? payload.ts : event.ts;
    const cause = this.describeCause(payload);

    const alert =
      payload.state === 'cleared'
        ? this.store.clear(event.service, alertId, ts, cause)
        : this.store.raise({
            service: event.service,
            alertId,
            entity: payload.entity ?? event.entity,
            type: typeof payload.type === 'string' ? payload.type : 'unknown',
            severity,
            message: typeof payload.message === 'string' ? payload.message : cause,
            cause,
            value: asNumber(payload.value),
            limit: asNumber(payload.limit),
            unit: typeof payload.unit === 'string' ? payload.unit : null,
            metadata: (payload.metadata as Record<string, unknown> | null) ?? null,
            ts,
          });

    if (alert) this.onChange(alert);
    return alert;
  }

  /**
   * Human readable cause: the measurement, its limit and any identifying
   * metadata the service attached (dish row/col, scan id, ...).
   */
  private describeCause(payload: ServiceAlertEvent): string {
    const parts: string[] = [];
    const value = asNumber(payload.value);
    const limit = asNumber(payload.limit);
    const unit = typeof payload.unit === 'string' ? payload.unit : '';

    if (value !== null) {
      parts.push(`${value}${unit ? ` ${unit}` : ''}`);
      if (limit !== null) parts.push(`${limit}${unit ? ` ${unit}` : ''} threshold`);
    } else if (limit !== null) {
      parts.push(`limit ${limit}${unit ? ` ${unit}` : ''}`);
    }
    if (payload.state === 'cleared') parts.push('condition cleared');

    const metadata = payload.metadata;
    if (metadata && typeof metadata === 'object') {
      for (const key of ['fault_code', 'scan_id', 'subarray', 'row', 'col', 'site_id', 'status']) {
        const entry = (metadata as Record<string, unknown>)[key];
        if (entry !== undefined && entry !== null && entry !== 'none') parts.push(`${key}=${String(entry)}`);
      }
    }

    return parts.length > 0 ? parts.join(', ') : (payload.message ?? 'Alert condition reported by the service');
  }
}
