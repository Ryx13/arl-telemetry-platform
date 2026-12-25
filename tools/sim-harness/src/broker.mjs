/**
 * Local MQTT broker for development and tests.
 *
 * The exam machine has no Docker and no mosquitto, so we run a pure-JS
 * MQTT 3.1.1 broker (aedes) that the real `arl-*` simulator binaries can
 * connect to exactly as they would to Eclipse Mosquitto.
 *
 *   node tools/sim-harness/src/broker.mjs [--port 1883]
 */
import net from 'node:net';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const aedesFactory = require('aedes');

export function createBroker({ port = 1883, host, log = () => {} } = {}) {
  const broker = aedesFactory({ concurrency: 200 });
  const counters = { published: 0, connections: 0 };

  broker.on('publish', (packet, client) => {
    // Ignore the broker's own $SYS style traffic; count everything else.
    if (client) counters.published += 1;
    if (process.env.BROKER_DEBUG === '1') {
      log(`[mqtt] ${packet.topic} (${packet.payload.length}b)`);
    }
  });
  broker.on('client', (client) => {
    counters.connections += 1;
    log(`[mqtt] client connected: ${client?.id ?? 'unknown'}`);
  });
  broker.on('clientDisconnect', (client) => {
    log(`[mqtt] client disconnected: ${client?.id ?? 'unknown'}`);
  });
  // aedes destroys the socket on an unmet protocol expectation unless someone
  // is listening, which then looks like a plain "connection closed by peer" at
  // the far end: say what actually happened instead.
  broker.on('clientError', (client, error) => {
    log(`[mqtt] client error: ${client?.id ?? 'unknown'}: ${error.message}`);
  });

  const server = net.createServer(broker.handle);
  return {
    broker,
    counters,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        const onBound = () => resolve({ port: server.address().port });
        // No host means a dual-stack [::] socket, so `tcp://localhost` works
        // whether the client resolves it to 127.0.0.1 or ::1.
        if (host) server.listen(port, host, onBound);
        else server.listen(port, onBound);
      }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => broker.close(resolve));
      }),
  };
}

const isMain = process.argv[1] && process.argv[1].endsWith('broker.mjs');
if (isMain) {
  const portArg = process.argv.indexOf('--port');
  const port = portArg > -1 ? Number(process.argv[portArg + 1]) : Number(process.env.MQTT_BROKER_PORT ?? 1883);
  const instance = createBroker({ port, log: (m) => console.log(m) });
  const { port: bound } = await instance.listen();
  console.log(`[broker] listening on mqtt://localhost:${bound} (anonymous access)`);
  setInterval(() => {
    console.log(
      `[broker] ${instance.counters.connections} connections, ${instance.counters.published} messages relayed`,
    );
  }, 30_000).unref();
  const shutdown = async () => {
    console.log('\n[broker] shutting down');
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
