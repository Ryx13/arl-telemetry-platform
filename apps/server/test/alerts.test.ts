import { beforeEach, describe, expect, it } from 'vitest';
import { AlertStore } from '../src/alerts/alertStore';
import { openDatabase, type Db } from '../src/db/database';
import type { AlertActor } from '@arl/shared';

const OPERATOR: AlertActor = { code: 'RS-1001', name: 'A. Researcher', source: 'api' };

function raise(store: AlertStore, ts = 1_000, alertId = 'dish_scan-dish-001-0001'): void {
  store.raise({
    service: 'rta',
    alertId,
    entity: 'dish-001-0001',
    type: 'dish_scan',
    severity: 'warning',
    message: 'Dish left the scan',
    cause: '4.2 dB against its limit of 3 dB',
    ts,
  });
}

describe('alert lifecycle', () => {
  let db: Db;
  let store: AlertStore;

  beforeEach(() => {
    db = openDatabase({ file: ':memory:', memory: true });
    store = new AlertStore(db.handle);
  });

  it('refuses to resolve an alert nobody acknowledged', () => {
    raise(store);

    const result = store.resolve('rta:dish_scan-dish-001-0001', OPERATOR, 'dish recovered', 2_000, null);

    expect(result).toBeNull();
    const stored = store.get('rta:dish_scan-dish-001-0001');
    // The important part: no invented signature in the audit trail.
    expect(stored?.ackTs).toBeNull();
    expect(stored?.ackBy).toBeNull();
    expect(stored?.resolvedTs).toBeNull();
    expect(stored?.handling).toBe('unacknowledged');
  });

  it('resolves after an acknowledgement and attributes each step', () => {
    raise(store);
    store.acknowledge('rta:dish_scan-dish-001-0001', OPERATOR, 'on it', 1_500);
    const resolved = store.resolve('rta:dish_scan-dish-001-0001', OPERATOR, 'dish recovered', 2_000, 'snr back to 9 dB');

    expect(resolved?.handling).toBe('resolved');
    expect(resolved?.ackTs).toBe(1_500);
    expect(resolved?.resolvedTs).toBe(2_000);
    expect(resolved?.resolvedBy?.code).toBe('RS-1001');
  });

  it('shows an alert as it stood at a replay cursor, not as it ended', () => {
    raise(store, 1_000);
    store.acknowledge('rta:dish_scan-dish-001-0001', OPERATOR, null, 3_000);
    store.resolve('rta:dish_scan-dish-001-0001', OPERATOR, 'recovered', 4_000, null);

    const past = store.list({ includeCleared: true, atTs: 2_000 });
    expect(past).toHaveLength(1);
    expect(past[0]?.handling).toBe('unacknowledged');
    expect(past[0]?.ackTs).toBeNull();
    expect(past[0]?.resolvedTs).toBeNull();
    expect(past[0]?.audit.map((entry) => entry.action)).toEqual(['raised']);

    const later = store.list({ includeCleared: true, atTs: 5_000 });
    expect(later[0]?.handling).toBe('resolved');
  });

  it('counts raised conditions separately from cleared ones', () => {
    raise(store, 1_000, 'a');
    raise(store, 1_000, 'b');
    store.clear('rta', 'b', 2_000);

    const summary = store.summary();
    expect(summary.total).toBe(2);
    // Both are unresolved, but only one condition is still being reported.
    expect(summary.unacknowledged).toBe(2);
    expect(summary.raised).toBe(1);
    expect(summary.byServiceRaised.rta).toBe(1);
  });
});
