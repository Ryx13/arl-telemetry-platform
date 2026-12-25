/**
 * Run a real ARL simulator against the local harness.
 *
 *   node tools/sim-harness/src/sim.mjs rta [--speedup 5]
 *   npm run sim:rta
 *
 * The binaries are the exam's own implementations, so whatever they publish is
 * exactly what the platform has to cope with. They expect container paths
 * ("/assets/..."), so this script writes a local copy of the service
 * configuration pointing at the assets extracted from the images and points the
 * broker/API environment variables at the local harness.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const simDir = path.join(root, 'resources/sim/arl-sim');

const argOf = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const service = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'rta';
const broker = argOf('broker', process.env.MQTT_BROKER_ADDRESS ?? 'localhost');
const api = argOf('api', process.env.ARL_API_ADDRESS ?? 'localhost');
const speedup = argOf('speedup', '');
const healthPort = argOf('health-port', '9100');

const binary = path.join(simDir, 'bin', `arl-${service}`);
const sourceConfig = path.join(simDir, 'config', `${service}.toml`);

if (!fs.existsSync(binary) || !fs.existsSync(sourceConfig)) {
  console.error(`[sim] no ${service} simulator found.`);
  console.error(`[sim] expected ${binary}`);
  console.error('[sim] the binaries ship in resources/sim/arl-sim (provided material, not part of the repo).');
  process.exit(1);
}

// Assets live either in a copy of the image (`docker cp arl-*:/assets`) or in
// the extracted copy we keep on disk for capture runs.
const assetCandidates = [
  path.join(simDir, 'assets'),
  path.join(simDir, 'extracted', 'arl-rta', 'assets'),
  path.join(simDir, 'extracted', `${service}`, 'assets'),
];
const assets = assetCandidates.find((candidate) => fs.existsSync(path.join(candidate, 'arl.geojson')));

const configPath = path.join(os.tmpdir(), `arl-${service}.local.toml`);

// Two simulators for one service present the same client id and health port, so
// the broker kicks each of them off every second and neither can publish
// anything. Refuse the second one rather than let it sabotage the first.
const lockPath = path.join(os.tmpdir(), `arl-sim-${service}.lock`);
const holder = (() => {
  try {
    return Number(fs.readFileSync(lockPath, 'utf8').trim());
  } catch {
    return 0;
  }
})();
if (holder > 0 && holder !== process.pid) {
  try {
    process.kill(holder, 0);
    console.error(`[sim] a ${service} simulator is already running (pid ${holder}).`);
    console.error(`[sim] stop it first, or use another service: sharing a broker client id kicks both off.`);
    process.exit(1);
  } catch {
    // Stale lock from a crashed run: fall through and take it over.
  }
}
fs.writeFileSync(lockPath, String(process.pid));
const releaseLock = () => {
  try {
    if (fs.readFileSync(lockPath, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lockPath);
  } catch {
    // Nothing to clean up.
  }
};
process.on('exit', releaseLock);
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

const config = fs
  .readFileSync(sourceConfig, 'utf8')
  .split('/assets')
  .join(assets ?? '/assets')
  .replace(/^address = "api"$/m, `address = "${api}"`)
  .replace(/^address = "mosquitto"$/m, `address = "${broker}"`);
fs.writeFileSync(configPath, config);

const args = ['run', '--config', configPath];
if (speedup) args.push('--speedup', speedup);

console.log(`[sim] ${service} -> mqtt://${broker}:1883, api http://${api}:8080`);
if (!assets) console.log('[sim] assets not found; the simulator may refuse to start (see resources/sim/arl-sim/README.md)');

const child = spawn(binary, args, {
  stdio: 'inherit',
  env: {
    ...process.env,
    MQTT_BROKER_ADDRESS: broker,
    MQTT_BROKER_PORT: process.env.MQTT_BROKER_PORT ?? '1883',
    ARL_API_ADDRESS: api,
    ARL_API_PORT: process.env.ARL_API_PORT ?? '8080',
    HEALTH_PORT: healthPort,
  },
});

child.on('exit', (code, signal) => process.exit(signal ? 0 : (code ?? 0)));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
