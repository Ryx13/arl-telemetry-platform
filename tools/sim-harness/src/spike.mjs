/**
 * Protocol discovery spike.
 *
 * Starts the dev broker, launches one or more `arl-*` simulator binaries
 * against it, records every message they publish, and writes a summary of the
 * topics plus the full retained `$topology` document for each service.
 *
 *   node tools/sim-harness/src/spike.mjs --services lwm,opg --seconds 25
 *
 * Output: tools/sim-harness/captures/<service>.ndjson and <service>.topology.json
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mqtt from 'mqtt';
import { createBroker } from './broker.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const harnessRoot = path.resolve(here, '..');
const repoRoot = path.resolve(harnessRoot, '../..');
const simRoot = path.join(repoRoot, 'resources/sim/arl-sim');
const captureDir = path.join(harnessRoot, 'captures');

const argOf = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const services = argOf('services', 'lwm').split(',').map((s) => s.trim()).filter(Boolean);
const seconds = Number(argOf('seconds', '20'));
const speedup = argOf('speedup', '1');
const scenario = argOf('scenario', '');

fs.mkdirSync(captureDir, { recursive: true });

const brokerInstance = createBroker({ port: 1883, log: (m) => console.log(m) });
await brokerInstance.listen();
console.log('[spike] broker up on :1883');

const topics = new Map(); // topic -> { count, lastPayload }
const perService = new Map(); // service -> [{ts, topic, payload}]

const client = mqtt.connect('mqtt://localhost:1883', {
  clientId: `arl-spike-${process.pid}`,
  clean: true,
  reconnectPeriod: 0,
});

await new Promise((resolve, reject) => {
  client.once('connect', resolve);
  client.once('error', reject);
});
client.subscribe('arl/#', { qos: 1 });

client.on('message', (topic, payload) => {
  const text = payload.toString('utf8');
  const svc = topic.split('/')[1];
  const entry = topics.get(topic) ?? { count: 0, last: null };
  entry.count += 1;
  entry.last = text;
  topics.set(topic, entry);

  const bucket = perService.get(svc) ?? [];
  if (bucket.length < 400_000) bucket.push({ topic, payload: text });
  perService.set(svc, bucket);
});

const children = [];
for (const svc of services) {
  const bin = path.join(simRoot, 'bin', `arl-${svc}`);
  if (!fs.existsSync(bin)) {
    console.warn(`[spike] missing binary ${bin}`);
    continue;
  }
  // Prefer the local config when present: it points geojson/assets_dir at the
  // assets extracted from the images, which the shipped container paths do not.
  const localConfig = path.join(repoRoot, 'resources/sim/local-config', `${svc}.toml`);
  const config = fs.existsSync(localConfig) ? localConfig : path.join(simRoot, 'config', `${svc}.toml`);
  const args = ['run', '--speedup', speedup, '--config', config];
  if (scenario) args.push('--scenario', scenario);
  const child = spawn(bin, args, {
    // The local configs use paths relative to the repository root.
    cwd: repoRoot,
    env: {
      ...process.env,
      MQTT_BROKER_ADDRESS: 'localhost',
      MQTT_BROKER_PORT: '1883',
      ARL_API_ADDRESS: 'localhost',
      ARL_API_PORT: '8080',
      HEALTH_PORT: String(9100 + children.length),
      RUST_LOG: process.env.RUST_LOG ?? 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.stdout.write(`[${svc}] ${d}`));
  child.stderr.on('data', (d) => process.stdout.write(`[${svc}!] ${d}`));
  child.on('exit', (code) => console.log(`[spike] ${svc} exited with ${code}`));
  children.push(child);
  console.log(`[spike] started ${svc} (pid ${child.pid})`);
}

await new Promise((r) => setTimeout(r, seconds * 1000));

for (const child of children) child.kill('SIGTERM');
await new Promise((r) => setTimeout(r, 1500));

client.end(true);
await brokerInstance.close();

// --- persist captures ------------------------------------------------------
for (const [svc, rows] of perService) {
  const file = path.join(captureDir, `${svc}.ndjson`);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n'));
  const topologyTopic = `arl/${svc}/$topology`;
  const topology = topics.get(topologyTopic)?.last;
  if (topology) {
    try {
      fs.writeFileSync(
        path.join(captureDir, `${svc}.topology.json`),
        JSON.stringify(JSON.parse(topology), null, 2),
      );
    } catch (error) {
      console.warn(`[spike] topology for ${svc} is not JSON: ${error.message}`);
      fs.writeFileSync(path.join(captureDir, `${svc}.topology.raw.json`), topology);
    }
  }
  console.log(`\n=== ${svc}: ${rows.length} messages, ${new Set(rows.map((r) => r.topic)).size} topics ===`);
}

const summary = [...topics.entries()]
  .map(([topic, v]) => ({ topic, count: v.count }))
  .sort((a, b) => a.topic.localeCompare(b.topic));
fs.writeFileSync(path.join(captureDir, 'topic-summary.json'), JSON.stringify(summary, null, 2));

for (const row of summary) console.log(String(row.count).padStart(6), row.topic);
console.log(`\n[capture] written to ${captureDir}`);
process.exit(0);
