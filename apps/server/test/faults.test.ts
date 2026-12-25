import { createServer, type Server, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Aedes from 'aedes';
// The package's typings describe `new Aedes()` but the runtime export is a
// factory function.
type AedesInstance = InstanceType<typeof Aedes>;
const createAedes = Aedes as unknown as () => AedesInstance;
import { openDatabase, type Db } from '../src/db/database';
import { Platform } from '../src/platform';
import { createLogger, setLogLevel } from '../src/logger';
import type { AppConfig } from '../src/config/env';

const logger = createLogger('faults');
setLogLevel('error');

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls a predicate, so a test never depends on one exact reconnection delay. */
async function waitFor(check: () => boolean, timeoutMs = 8_000, stepMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await wait(stepMs);
  }
  return check();
}

function baseConfig(port: number, overrides: Partial<AppConfig['ingest']> = {}): AppConfig {
  return {
    mqtt: {
      url: `mqtt://127.0.0.1:${port}`,
      host: '127.0.0.1',
      port,
      tls: false,
      clientId: `faults-${Math.random().toString(16).slice(2, 10)}`,
    },
    // The ARL API is deliberately unreachable: the platform must survive it.
    api: { baseUrl: 'http://127.0.0.1:1', timeoutMs: 300 },
    http: { port: 0, host: '127.0.0.1', corsOrigins: ['http://localhost:5173'] },
    db: { file: ':memory:' },
    logLevel: 'error',
    ingest: {
      queueCapacity: 1000,
      batchSize: 50,
      flushIntervalMs: 50,
      retentionHours: 1,
      ...overrides,
    },
    researcherCacheTtlMs: 0,
    commandAckTimeoutMs: 300,
  };
}

function listen(broker: AedesInstance, port = 0): Promise<{ server: Server; port: number }> {
  const server = createServer(broker.handle);
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  liveSockets.set(server, sockets);
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as { port: number }).port });
    });
  });
}

const liveSockets = new WeakMap<Server, Set<Socket>>();

/**
 * Pulls the broker out from under the platform.
 *
 * Existing sockets are destroyed first: a graceful close would wait for the
 * client that is about to reconnect, which is exactly the deadlock this test
 * is trying to force the platform out of.
 */
function closeBroker(broker: AedesInstance, server: Server): Promise<void> {
  for (const socket of liveSockets.get(server) ?? []) socket.destroy();
  const done = new Promise<void>((resolve) => server.close(() => resolve()));
  broker.close();
  return Promise.race([done, wait(3_000)]);
}

describe('broker loss', () => {
  let broker: AedesInstance;
  let server: Server;
  let port = 0;
  let db: Db;
  let platform: Platform;

  beforeAll(async () => {
    broker = createAedes();
    ({ server, port } = await listen(broker));

    db = openDatabase({ file: ':memory:', memory: true });
    platform = new Platform({ config: baseConfig(port), logger, db });
    platform.start();
    await waitFor(() => platform.connected);
  });

  afterAll(async () => {
    await platform.stop();
    db.close();
    if (server.listening) await closeBroker(broker, server);
  });

  // A broker restart plus reconnection backoff takes longer than the default.
  it('reports the broker as down and resumes ingesting when it returns', async () => {
    expect(platform.ingestStats().connected).toBe(true);

    // The broker dies under a running platform: a publisher loss must show in
    // the health counters rather than as a silent empty dashboard.
    await closeBroker(broker, server);
    const down = await waitFor(() => !platform.connected, 6_000);
    expect(down).toBe(true);
    expect(platform.ingestStats().broker).toContain(String(port));

    // Publishing while offline is refused, not queued into the void.
    await expect(
      platform.publish('arl/rta/dish-001/telemetry/normal', { v: 1, ts: Date.now() }),
    ).rejects.toThrow(/not connected/i);

    // The broker comes back on the same address; the client reconnects by itself.
    broker = createAedes();
    ({ server } = await listen(broker, port));
    const back = await waitFor(() => platform.connected, 10_000);
    expect(back).toBe(true);

    const before = platform.ingestStats().written;
    await platform.publish('arl/rta/dish-001/telemetry/normal', {
      v: 1,
      ts: Date.now(),
      entity: 'dish-001',
      temperature_k: 290.5,
    });
    const ingested = await waitFor(() => platform.ingestStats().written > before, 4_000);
    expect(ingested).toBe(true);
  }, 30_000);
});

describe('backpressure', () => {
  let broker: AedesInstance;
  let server: Server;
  let db: Db;
  let platform: Platform;

  beforeAll(async () => {
    broker = createAedes();
    const listened = await listen(broker);
    server = listened.server;

    db = openDatabase({ file: ':memory:', memory: true });
    // A tiny queue with a slow flush: the ring buffer must shed the excess and
    // keep the process answering instead of growing without bound.
    platform = new Platform({
      config: baseConfig(listened.port, { queueCapacity: 5, batchSize: 100, flushIntervalMs: 4_000 }),
      logger,
      db,
    });
    platform.start();
    await waitFor(() => platform.connected);
  });

  afterAll(async () => {
    await platform.stop();
    db.close();
    await closeBroker(broker, server);
  });

  it('sheds load instead of stalling when the write queue overflows', async () => {
    const batch = Array.from({ length: 200 }, (_, index) =>
      platform.publish('arl/lwm/lwm-1/telemetry/weather', {
        v: 1,
        ts: Date.now(),
        entity: 'lwm-1',
        temperature_k: 290 + index / 100,
        seq: index,
      }),
    );
    await Promise.all(batch);
    await wait(600);

    const stats = platform.ingestStats();
    expect(stats.received).toBeGreaterThanOrEqual(200);
    expect(stats.dropped).toBeGreaterThan(0);
    // The queue never grows past its capacity; the platform stays responsive.
    expect(stats.queueDepth).toBeLessThanOrEqual(5);

    // The rows that survived the shed are still written on the next flush.
    const flushed = await waitFor(() => platform.ingestStats().written > 0, 8_000);
    expect(flushed).toBe(true);
  }, 30_000);
});
