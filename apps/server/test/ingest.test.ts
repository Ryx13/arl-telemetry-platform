import { createServer, type Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Aedes from 'aedes';
// The package's typings describe `new Aedes()` but the runtime export is a
// plain factory function.
type AedesInstance = InstanceType<typeof Aedes>;
const createAedes = Aedes as unknown as () => AedesInstance;
import {
  parseTopic,
  matchTopicPattern,
  commandTopic,
  ackTopic,
  topologyTopic,
  subscriptionFilter,
} from '../src/core/topics';
import { openDatabase, type Db } from '../src/db/database';
import { Platform } from '../src/platform';
import { createLogger, setLogLevel } from '../src/logger';
import type { AppConfig } from '../src/config/env';

const logger = createLogger('test');
setLogLevel('error');

function testConfig(port: number): AppConfig {
  return {
    mqtt: {
      url: `mqtt://127.0.0.1:${port}`,
      host: '127.0.0.1',
      port,
      tls: false,
      clientId: `test-${Math.random().toString(16).slice(2, 10)}`,
    },
    api: { baseUrl: 'http://127.0.0.1:1', timeoutMs: 500 },
    http: { port: 0, host: '127.0.0.1', corsOrigins: ['http://localhost:5173'] },
    db: { file: ':memory:' },
    logLevel: 'error',
    ingest: { queueCapacity: 1000, batchSize: 50, flushIntervalMs: 50, retentionHours: 1 },
    researcherCacheTtlMs: 0,
    commandAckTimeoutMs: 2000,
  };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('topic parsing', () => {
  it('parses every topic family the services use', () => {
    expect(parseTopic('arl/rta/$topology')).toMatchObject({ service: 'rta', category: 'topology' });
    expect(parseTopic('arl/lwm/lwm-2/telemetry/weather')).toMatchObject({
      service: 'lwm',
      category: 'telemetry',
      entity: 'lwm-2',
      name: 'weather',
    });
    expect(parseTopic('arl/opg/batteries/state/soc_pct')).toMatchObject({
      category: 'state',
      entity: 'batteries',
      name: 'soc_pct',
    });
    expect(parseTopic('arl/rta/events/alert')).toMatchObject({ category: 'events', name: 'alert' });
    expect(parseTopic('arl/rta/ack/4f2c')).toMatchObject({ category: 'ack', name: '4f2c' });
  });

  it('rejects topics outside the ARL namespace', () => {
    expect(parseTopic('foo/rta/telemetry/x')).toBeNull();
    expect(parseTopic('arl/rta')).toBeNull();
    expect(parseTopic('arl/rta/dish-001/telemetry')).toBeNull();
  });

  it('builds topics and matches topology wildcards', () => {
    expect(commandTopic('rta', 'main', 'start_scan')).toBe('arl/rta/main/cmd/start_scan');
    expect(ackTopic('rta', 'abc')).toBe('arl/rta/ack/abc');
    expect(topologyTopic('lwm')).toBe('arl/lwm/$topology');
    expect(subscriptionFilter()).toBe('arl/+/#');
    expect(matchTopicPattern('arl/lwm/+/telemetry/weather', 'arl/lwm/lwm-3/telemetry/weather')).toBe(true);
    expect(matchTopicPattern('arl/lwm/+/telemetry/weather', 'arl/lwm/lwm-3/telemetry/pan')).toBe(false);
  });
});

describe('ingestion pipeline', () => {
  let broker: AedesInstance;
  let server: Server;
  let port = 0;
  let db: Db;
  let platform: Platform;

  beforeAll(async () => {
    broker = createAedes();
    server = createServer(broker.handle);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;

    db = openDatabase({ file: ':memory:', memory: true });
    platform = new Platform({ config: testConfig(port), logger, db });
    platform.start();
    await wait(600);
  });

  afterAll(async () => {
    await platform.stop();
    db.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => broker.close(() => resolve()));
  });

  async function publish(topic: string, payload: unknown): Promise<void> {
    await platform.publish(topic, payload);
  }

  it('ingests a topology, telemetry, state and an alert', async () => {
    await publish('arl/rta/$topology', {
      v: 1,
      service: 'rta',
      version: 'test-1',
      entities: [
        { id: 'dish-001', kind: 'dish', row: 0, col: 0 },
        { id: 'main', kind: 'subarray' },
      ],
      streams: [
        {
          topic: 'arl/rta/+/telemetry/normal',
          entity_kinds: ['dish'],
          period_s: 120,
          fields: [{ key: 'temperature_k', type: 'float', unit: 'K' }],
        },
      ],
      state: [{ topic: 'arl/rta/+/state/enabled', type: 'bool' }],
      events: [{ topic: 'arl/rta/events/alert' }],
      controls: [],
    });

    const now = Date.now();
    await publish('arl/rta/dish-001/telemetry/normal', {
      v: 1,
      ts: now,
      seq: 1,
      entity: 'dish-001',
      temperature_k: 290.5,
    });
    // seq 2 is missing on purpose: the platform must count exactly one gap.
    await publish('arl/rta/dish-001/telemetry/normal', {
      v: 1,
      ts: now + 1000,
      seq: 3,
      entity: 'dish-001',
      temperature_k: 291.5,
    });
    await publish('arl/rta/dish-001/state/enabled', { v: 1, ts: now, entity: 'dish-001', item: 'enabled', value: true });
    await publish('arl/rta/events/alert', {
      v: 1,
      ts: now,
      entity: 'dish-001',
      alert_id: 'rta-dish_temperature-dish-001-0001',
      type: 'dish_temperature',
      severity: 'critical',
      state: 'raised',
      value: 348.4,
      limit: 340,
      unit: 'K',
      metadata: { fault_code: 'overheat' },
    });

    await wait(400);

    const view = platform.view('rta');
    expect(view.topology?.version).toBe('test-1');
    expect(view.sample('normal', 'dish-001')?.data.temperature_k).toBe(291.5);
    expect(view.state('dish-001', 'enabled')).toBe(true);
    expect(view.stalenessS).not.toBeNull();

    const stats = platform.ingestStats();
    expect(stats.written).toBeGreaterThanOrEqual(2);
    expect(stats.parseErrors).toBe(0);
    expect(stats.sequenceGaps).toBe(1);

    expect(platform.samples.count('rta', now - 1, now + 10_000)).toBe(2);

    const alerts = platform.alerts.list({ includeCleared: true });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      severity: 'critical',
      condition: 'raised',
      handling: 'unacknowledged',
      entity: 'dish-001',
      unit: 'K',
    });
    expect(alerts[0]?.cause).toContain('348.4 K');
    expect(alerts[0]?.audit.map((entry) => entry.action)).toEqual(['raised']);

    // Replay reads the same service code from SQLite at a cursor.
    const replayed = platform.replayView('rta', now + 500, 600_000);
    expect(replayed.mode).toBe('replay');
    expect(replayed.sample('normal', 'dish-001')?.data.temperature_k).toBe(290.5);
  });

  it('rejects telemetry without a timestamp and counts it as a parse error', async () => {
    const before = platform.ingestStats();
    await publish('arl/rta/dish-001/telemetry/normal', { v: 1, entity: 'dish-001', temperature_k: 290 });
    await wait(200);
    const after = platform.ingestStats();
    expect(after.parseErrors).toBe(before.parseErrors + 1);
    expect(after.written).toBe(before.written);
  });

  it('moves an alert through acknowledge and resolve with an audit trail', async () => {
    const key = 'rta:rta-dish_temperature-dish-001-0001';
    const actor = { code: 'arl-b7m', name: 'B. Mokoena' };

    const acknowledged = platform.alerts.acknowledge(key, actor, 'Investigating dish cooling', Date.now());
    expect(acknowledged?.handling).toBe('acknowledged');
    expect(acknowledged?.ackBy?.code).toBe('arl-b7m');

    // A cleared condition does not resolve the alert: a researcher must sign it off.
    const cleared = platform.alerts.clear('rta', 'rta-dish_temperature-dish-001-0001', Date.now());
    expect(cleared?.condition).toBe('cleared');
    expect(cleared?.handling).toBe('acknowledged');

    const resolved = platform.alerts.resolve(key, actor, 'Cooling restored', Date.now(), 'condition cleared');
    expect(resolved?.handling).toBe('resolved');
    expect(resolved?.resolvedBy?.code).toBe('arl-b7m');
    expect(resolved?.audit.map((entry) => entry.action)).toEqual([
      'raised',
      'acknowledged',
      'cleared',
      'resolved',
    ]);
  });
});
