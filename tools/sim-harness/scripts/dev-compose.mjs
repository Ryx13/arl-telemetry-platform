#!/usr/bin/env node
/**
 * One-command development stack.
 *
 * Starts the four processes the dashboard needs, in dependency order, and
 * multiplexes their output with a prefix. The exam environment has no Docker,
 * no Mosquitto and no PostgreSQL, so the broker and the ARL API are the pure-JS
 * stand-ins from `tools/sim-harness` rather than the bundled containers.
 *
 *   npm run dev                # broker + mock API + platform + client
 *   npm run dev -- --no-web    # headless (API on :4000 only)
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const args = new Set(process.argv.slice(2));
const withWeb = !args.has('--no-web');

const COLORS = { broker: 36, api: 35, server: 32, web: 33 };
const children = [];
let shuttingDown = false;

function run(name, command, commandArgs, cwd = root, extraEnv = {}) {
  const child = spawn(command, commandArgs, {
    cwd,
    env: { ...process.env, ...extraEnv, FORCE_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  });
  children.push({ name, child });

  const prefix = `\x1b[${COLORS[name] ?? 37}m[${name}]\x1b[0m `;
  const write = (stream) => (chunk) => {
    for (const line of chunk.toString().split('\n')) {
      if (line.trim().length > 0) stream.write(`${prefix}${line}\n`);
    }
  };
  child.stdout.on('data', write(process.stdout));
  child.stderr.on('data', write(process.stderr));
  child.on('exit', (code) => {
    if (!shuttingDown) process.stdout.write(`${prefix}exited with code ${code}\n`);
  });
  return child;
}

function shutdown(signal = 'SIGINT') {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stdout.write(`\n[dev] ${signal} received, stopping ${children.length} processes\n`);
  for (const { child } of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
  setTimeout(() => process.exit(0), 500).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

const mqttPort = process.env.MQTT_BROKER_PORT ?? '1883';
const apiPort = process.env.ARL_API_PORT ?? '8080';

run('broker', process.execPath, [path.join(here, '../src/broker.mjs'), '--port', mqttPort]);
run('api', process.execPath, [path.join(here, '../src/mock-arl-api.mjs'), '--port', apiPort]);

// Give the broker a moment to accept connections before the platform subscribes.
setTimeout(() => {
  // Point the platform at the sandbox this script just started. `.env` holds the
  // real exam endpoints (that is how the graded deployment is configured); a
  // local run must not depend on them being reachable.
  const local = {
    MQTT_BROKER_ADDRESS: '127.0.0.1',
    MQTT_BROKER_PORT: mqttPort,
    ARL_API_ADDRESS: '127.0.0.1',
    ARL_API_PORT: apiPort,
  };
  // Watch mode: a server edit should not cost a full stack restart, and the
  // platform rebuilds its live view from SQLite on every boot anyway.
  run('server', 'npx', ['tsx', 'watch', 'apps/server/src/index.ts'], root, local);
  if (withWeb) {
    // vite.config.ts owns host/port; passing --host here would override it.
    setTimeout(() => run('web', 'npx', ['vite'], path.join(root, 'apps/web')), 1500);
    process.stdout.write('\n[dev] dashboard: http://localhost:5173  (API http://localhost:4000)\n\n');
  } else {
    process.stdout.write('\n[dev] platform API: http://localhost:4000\n\n');
  }
}, 800);
