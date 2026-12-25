#!/usr/bin/env node
/**
 * End-to-end platform check against a running stack (`npm run dev`).
 *
 * Unlike the unit tests, this exercises the real broker, the real ARL API and
 * the real database: it publishes over MQTT, drives the HTTP API and listens on
 * the socket, so it proves the three services, the command pipeline, the alert
 * lifecycle and replay all work together.
 *
 *   npm run verify
 *   BASE=http://127.0.0.1:4000 MQTT_URL=mqtt://127.0.0.1:1883 npm run verify
 */
import mqtt from 'mqtt';
import { io } from 'socket.io-client';

const BASE = process.env.BASE ?? 'http://127.0.0.1:4000';
const MQTT_URL = process.env.MQTT_URL ?? 'mqtt://127.0.0.1:1883';
const MQTT_USERNAME = process.env.MQTT_BROKER_USER ?? process.env.MQTT_BROKER_USERNAME ?? '';
const MQTT_PASSWORD = process.env.MQTT_BROKER_PASSWORD ?? '';

let passed = 0;
const failures = [];

function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  ok    ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const section = (title) => console.log(`\n${title}`);

/**
 * One request, retried once on a dropped socket.
 *
 * Node keeps connections alive; a server that closes an idle one as the next
 * request goes out surfaces as ECONNRESET, which says nothing about the URL
 * under test. Retrying once keeps the report about the platform.
 */
async function request(path, init) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(`${BASE}${path}`, init);
      return { status: response.status, body: await response.json().catch(() => null) };
    } catch (error) {
      const retried = error?.cause?.code === 'ECONNRESET' || error?.cause?.code === 'ECONNREFUSED';
      if (attempt >= 2 || !retried) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

const get = (path) => request(path);

const post = (path, payload) =>
  request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

const command = (service, entity, control, value, researcher) =>
  post(`/api/services/${service}/commands`, { entity, control, value, researcher });

const accepted = (body) => ['accepted', 'in_progress', 'completed'].includes(body?.state);

// ---------------------------------------------------------------------------
section('Platform');
// ---------------------------------------------------------------------------

const health = await get('/api/health');
check('the platform answers /api/health', health.body?.ok === true);
check('the broker connection is up', health.body?.broker?.connected === true, health.body?.broker?.url);
check('the ARL API is configured', typeof health.body?.api?.baseUrl === 'string', health.body?.api?.baseUrl);
check('the database is open', typeof health.body?.database?.file === 'string');

const ingest = (await get('/api/ingest')).body;
check('ingestion is running', (ingest?.received ?? 0) > 0, `${ingest?.received ?? 0} messages received`);
check('nothing is being dropped', (ingest?.dropped ?? 0) === 0, `dropped ${ingest?.dropped ?? 0}, queue ${ingest?.queueDepth ?? 0}`);
check('no parse errors', (ingest?.parseErrors ?? 0) === 0, `parse errors ${ingest?.parseErrors ?? 0}`);

// ---------------------------------------------------------------------------
section('Services');
// ---------------------------------------------------------------------------

const services = (await get('/api/services')).body ?? [];
const ids = services.map((service) => service.id);
check('rta, lwm and opg are all registered', ['rta', 'lwm', 'opg'].every((id) => ids.includes(id)), ids.join(', '));

for (const service of services) {
  check(`${service.id}: topology accepted`, service.topologyAvailable === true);
  check(`${service.id}: online`, service.online === true, `staleness ${service.stalenessS}s`);

  const raw = (await get(`/api/services/${service.id}/raw`)).body;
  const streams = raw?.streams ?? [];
  const rows = streams.flatMap((stream) => stream.rows ?? []);
  check(`${service.id}: streams carry rows`, streams.length > 0 && rows.length > 0, `${streams.length} streams, ${rows.length} rows`);
  check(`${service.id}: newest sample is recent`, rows.length > 0 && Date.now() - Math.max(...rows.map((row) => row.ts)) < 300_000);
}

// ---------------------------------------------------------------------------
section('Researcher register (per service)');
// ---------------------------------------------------------------------------

const lwmValid = await post('/api/researchers/verify', { code: 'arl-as3', service: 'lwm' });
check('arl-as3 is valid for lwm', lwmValid.body?.valid === true, lwmValid.body?.researcher?.name);
const rtaOnly = await post('/api/researchers/verify', { code: 'arl-b7m', service: 'lwm' });
check('an RTA-only code is refused for lwm', rtaOnly.body?.valid === false, rtaOnly.body?.reason);
const unknownCode = await post('/api/researchers/verify', { code: 'nobody-here', service: 'lwm' });
check('an unknown code is refused', unknownCode.body?.valid === false, unknownCode.body?.reason);
const blankCode = await post('/api/researchers/verify', { code: '   ', service: 'lwm' });
check('a blank code is a 400', blankCode.status === 400);

// ---------------------------------------------------------------------------
section('Command pipeline');
// ---------------------------------------------------------------------------

const wrongCode = await command('lwm', 'lwm-1', 'sample_interval', 30, 'arl-b7m');
check('a code from another service never reaches the broker', wrongCode.body?.state === 'rejected', wrongCode.body?.reason);

const invalidValue = await command('lwm', 'lwm-1', 'sample_interval', 'fast', 'arl-as3');
check('a non-numeric value is refused', invalidValue.status === 400, invalidValue.body?.error);

const unknownControl = await command('lwm', 'lwm-1', 'no_such_control', 1, 'arl-as3');
check('an unknown control is refused', unknownControl.status === 400, unknownControl.body?.error);

const unknownEntity = await command('lwm', 'lwm-99', 'sample_interval', 30, 'arl-as3');
check('an unknown entity is refused', unknownEntity.status === 400, unknownEntity.body?.error);

const blocked = await command('lwm', 'lwm-1', 'sample_interval', 15, 'arl-as3');
check('lwm blocks a 15 s interval', blocked.body?.state === 'blocked', blocked.body?.message);

const lwmInterval = await command('lwm', 'lwm-1', 'sample_interval', 30, 'arl-as3');
check('lwm accepts a 30 s interval', accepted(lwmInterval.body), lwmInterval.body?.state);

const opgPriority = await command('opg', 'global', 'generation_priority', 'nonsense', 'arl-f2l');
check('opg blocks an unknown generation priority', opgPriority.body?.state === 'blocked' || opgPriority.status === 400, opgPriority.body?.state);

const opgReserve = await command('opg', 'batteries', 'battery_reserve', 25, 'arl-f2l');
check('opg accepts a 25 % battery reserve', accepted(opgReserve.body), opgReserve.body?.state);

const rtaTarget = await command('rta', 'main', 'set_target', 'not-a-target', 'arl-b7m');
check('rta refuses an unknown target', ['blocked', 'rejected'].includes(rtaTarget.body?.state), rtaTarget.body?.message);

const rtaScan = await command('rta', 'main', 'start_scan', true, 'arl-b7m');
check('rta answers a start_scan', typeof rtaScan.body?.state === 'string', `${rtaScan.body?.state}: ${rtaScan.body?.message ?? ''}`);

const history = (await get('/api/services/lwm/commands')).body ?? [];
check('the command history keeps the records', history.length > 0, `${history.length} records`);
check('every record names its researcher', history.every((record) => typeof record.researcher === 'string'));

// ---------------------------------------------------------------------------
section('Alert lifecycle');
// ---------------------------------------------------------------------------

const client = await mqtt.connectAsync(MQTT_URL, {
  clientId: `arl-verify-${process.pid}`,
  ...(MQTT_USERNAME ? { username: MQTT_USERNAME, password: MQTT_PASSWORD } : {}),
});

const alertId = `verify-${Date.now()}`;
const envelope = (state) =>
  JSON.stringify({
    v: 1,
    ts: Date.now(),
    entity: 'lwm-1',
    alert_id: alertId,
    type: 'verification_probe',
    severity: 'warning',
    state,
    value: 1,
    limit: 0,
    unit: 'probe',
    message: 'platform verification probe',
  });

await client.publishAsync('arl/lwm/events/alert', envelope('raised'));
await new Promise((resolve) => setTimeout(resolve, 800));

const listed = (await get('/api/alerts')).body?.alerts ?? [];
const probe = listed.find((alert) => alert.key?.includes(alertId));
check('a raised alert appears in the annunciator list', Boolean(probe), probe?.key);

if (probe) {
  const crossAck = await post('/api/alerts/acknowledge', { key: probe.key, researcher: 'arl-b7m' });
  check('a cross-service code cannot acknowledge', crossAck.status === 400, crossAck.body?.error);

  // Acknowledge then resolve is the required order; a resolve that skipped the
  // acknowledgement would record a signature nobody gave.
  const skipAck = await post('/api/alerts/resolve', {
    key: probe.key,
    researcher: 'arl-as3',
    note: 'resolving without acknowledging',
  });
  check('resolve without an acknowledgement is refused', skipAck.status === 409, skipAck.body?.error);

  const ack = await post('/api/alerts/acknowledge', { key: probe.key, researcher: 'arl-as3', note: 'verification' });
  check('acknowledge records the researcher', ack.status === 200 && ack.body?.handling === 'acknowledged', ack.body?.ackBy?.name);

  const noCause = await post('/api/alerts/resolve', { key: probe.key, researcher: 'arl-as3', note: '' });
  check('resolve without a cause is refused', noCause.status === 400, noCause.body?.error);

  const resolved = await post('/api/alerts/resolve', {
    key: probe.key,
    researcher: 'arl-as3',
    note: 'probe cleared after verification',
  });
  check('resolve records the cause', resolved.status === 200 && resolved.body?.handling === 'resolved', resolved.body?.resolvedBy?.code);
  check(
    'the audit trail keeps every step',
    (resolved.body?.audit ?? []).length >= 2,
    (resolved.body?.audit ?? []).map((entry) => entry.action).join(' -> '),
  );

  await client.publishAsync('arl/lwm/events/alert', envelope('cleared'));
  await new Promise((resolve) => setTimeout(resolve, 600));
}

const unknownAlert = await post('/api/alerts/acknowledge', { key: 'no-such-alert', researcher: 'arl-as3' });
check('an unknown alert key is a 404', unknownAlert.status === 404);
await client.endAsync();

// ---------------------------------------------------------------------------
section('Replay');
// ---------------------------------------------------------------------------

const socket = io(BASE, { transports: ['websocket'] });
const once = (event, predicate = () => true, timeoutMs = 5_000) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    socket.on(event, (payload) => {
      if (!predicate(payload)) return;
      clearTimeout(timer);
      resolve(payload);
    });
  });

const hello = await once('platform:hello');
check('platform:hello carries all three snapshots', (hello?.snapshots ?? []).length === 3, (hello?.snapshots ?? []).map((s) => s.service).join(', '));
check('the recorded extent is published', typeof hello?.replay?.dataFromTs === 'number' && typeof hello?.replay?.dataToTs === 'number');

socket.emit('replay:start', {});
const started = await once('replay:state', (state) => state.active === true);
check('replay starts a cursor', started?.active === true, started ? new Date(started.cursorTs).toISOString() : 'no state');

const frame = await once('replay:frame');
check('a frame carries all three services in replay mode', (frame?.snapshots ?? []).length === 3 && (frame?.snapshots ?? []).every((s) => s.mode === 'replay'), (frame?.snapshots ?? []).map((s) => `${s.service}:${s.mode}`).join(' '));
check('the frame pins alerts to the cursor', Array.isArray(frame?.alerts));
check('the frame captions the cursor with events', Array.isArray(frame?.events), `${frame?.events?.length ?? 0} events`);

const duringReplay = await command('lwm', 'lwm-1', 'sample_interval', 30, 'arl-as3');
check('commands are refused while replaying', duringReplay.status === 409, duringReplay.body?.error);

socket.emit('replay:play', {});
const playing = await once('replay:state', (state) => state.playing === true);
check('play moves the transport', playing?.playing === true, `speed ${playing?.speed}`);

socket.emit('replay:pause', {});
const paused = await once('replay:state', (state) => state.playing === false);
check('pause stops the transport', paused?.playing === false);

socket.emit('replay:stop', {});
const stopped = await once('replay:state', (state) => state.active === false);
check('stop returns to live', stopped?.active === false);

// The period is the operator's choice, not a fixed last fifteen minutes.
const extentTo = hello?.replay?.dataToTs ?? Date.now();
const extentFrom = hello?.replay?.dataFromTs ?? extentTo - 60 * 60_000;
const windowTo = Math.min(extentTo, extentFrom + 45 * 60_000);
const windowFrom = Math.max(extentFrom, windowTo - 20 * 60_000);
if (windowTo - windowFrom >= 60_000) {
  socket.emit('replay:start', { fromTs: windowFrom, toTs: windowTo });
  const windowed = await once('replay:state', (state) => state.active === true);
  check(
    'a chosen period is honoured',
    Math.abs(windowed.fromTs - windowFrom) <= 1_000 && Math.abs(windowed.toTs - windowTo) <= 1_000,
    windowed ? `${Math.round((windowed.toTs - windowed.fromTs) / 60_000)} min` : 'no state',
  );
  socket.emit('replay:stop', {});
  await once('replay:state', (state) => state.active === false);
} else {
  check('a chosen period is honoured', true, 'skipped: not enough recorded history');
}

const live = await once('service:snapshot', (snapshot) => snapshot.mode === 'live');
check('live snapshots resume', live?.mode === 'live', live?.service);
socket.close();

// ---------------------------------------------------------------------------

console.log(`\n${passed} checks passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.log('\nFailures:');
  for (const failure of failures) console.log(` - ${failure}`);
  process.exit(1);
}
