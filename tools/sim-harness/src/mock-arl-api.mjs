/**
 * Mock ARL API.
 *
 * A dependency-free re-implementation of the endpoints the platform uses, so
 * the dashboard can be developed and demonstrated on a machine without Docker
 * or PostgreSQL (the real `arl-api` binary needs both). It serves the *real*
 * seed data shipped in the exam bundle:
 *
 *   resources/sim/arl-sim/extracted/arl-api/seed/{researchers.csv,targets.csv,alert_limits.toml}
 *
 * Endpoints (mirroring arl-api-spec):
 *   GET  /healthz
 *   GET  /v1/researchers/:code
 *   POST /v1/researchers/verify          {code, service} -> {valid, reason}
 *   GET  /v1/targets[?category=]
 *   GET  /v1/targets/:id
 *   GET  /v1/alert-limits/:service
 *   GET  /v1/backlog/:service/streams
 *   GET  /v1/backlog/:service.csv
 *
 * Fault injection for resilience testing:
 *   MOCK_API_FAIL_RATE=0.2   fail 20% of requests with 500/429
 *   MOCK_API_LATENCY_MS=250  add latency to every response
 *   MOCK_API_READ_ONLY=1     reject writes with 403 like the live deployment
 *
 *   node tools/sim-harness/src/mock-arl-api.mjs --port 8080
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const seedDir =
  process.env.MOCK_API_SEED_DIR ??
  path.join(repoRoot, 'resources/sim/arl-sim/extracted/arl-api/seed');

const argOf = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const port = Number(argOf('port', process.env.ARL_API_PORT ?? 8080));
const failRate = Number(process.env.MOCK_API_FAIL_RATE ?? 0);
const latencyMs = Number(process.env.MOCK_API_LATENCY_MS ?? 0);
const readOnly = process.env.MOCK_API_READ_ONLY === '1';

// --- seed loading ----------------------------------------------------------

function parseCsv(text) {
  const [headerLine, ...lines] = text.trim().split(/\r?\n/);
  const headers = headerLine.split(',').map((h) => h.trim());
  return lines
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const cells = line.split(',');
      const row = {};
      headers.forEach((h, i) => {
        row[h] = (cells[i] ?? '').trim();
      });
      return row;
    });
}

function parseSimpleToml(text) {
  // Only the flat `[service]` + `"key" = value` shape alert_limits.toml uses.
  const result = {};
  let section = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sectionMatch = /^\[(.+)]$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1].trim();
      result[section] = {};
      continue;
    }
    const kv = /^"?([^"=]+?)"?\s*=\s*(.+)$/.exec(line);
    if (kv && section) {
      const value = Number(kv[2]);
      result[section][kv[1].trim()] = Number.isFinite(value) ? value : kv[2];
    }
  }
  return result;
}

/** Derive a unit from an alert-limit key, matching the real API's behaviour. */
function unitForKey(key) {
  if (key.endsWith('_ms')) return 'm/s';
  if (key.endsWith('_k')) return 'K';
  if (key.endsWith('_pct')) return '%';
  if (key.endsWith('_km')) return 'km';
  if (key.endsWith('_v')) return 'V';
  if (key.endsWith('_w')) return 'W';
  if (key.endsWith('_h')) return 'h';
  if (key.endsWith('_days')) return 'days';
  if (key.endsWith('_mm')) return 'mm';
  if (key.endsWith('_mm_h')) return 'mm/h';
  if (key.endsWith('_ppm')) return 'ppm';
  if (key.endsWith('_ntu')) return 'NTU';
  return null;
}

const researchers = new Map();
const targets = new Map();
let alertLimits = {};
let targetsFile;
let researchersFile;
let limitsFile;

try {
  researchersFile = path.join(seedDir, 'researchers.csv');
  for (const row of parseCsv(fs.readFileSync(researchersFile, 'utf8'))) {
    researchers.set(row.code, {
      code: row.code,
      name: row.name,
      experiments: (row.experiments ?? '')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean),
      status: row.status || 'active',
    });
  }
} catch (error) {
  console.warn(`[mock-api] could not read ${researchersFile}: ${error.message}`);
}

try {
  targetsFile = path.join(seedDir, 'targets.csv');
  for (const row of parseCsv(fs.readFileSync(targetsFile, 'utf8'))) {
    targets.set(row.id, {
      id: row.id,
      name: row.name,
      ra_rad: Number(row.ra_rad),
      dec_rad: Number(row.dec_rad),
      fov_rad: Number(row.fov_rad),
      category: row.category,
      asset_id: row.asset_id || null,
    });
  }
} catch (error) {
  console.warn(`[mock-api] could not read ${targetsFile}: ${error.message}`);
}

try {
  limitsFile = path.join(seedDir, 'alert_limits.toml');
  alertLimits = parseSimpleToml(fs.readFileSync(limitsFile, 'utf8'));
} catch (error) {
  console.warn(`[mock-api] could not read ${limitsFile}: ${error.message}`);
}

const APP_START = Date.now();

// --- server ----------------------------------------------------------------

const app = express();
app.use(express.json({ limit: '64kb' }));
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('cache-control', 'no-store');
  const delay = latencyMs > 0 ? latencyMs : 0;
  setTimeout(() => {
    if (failRate > 0 && Math.random() < failRate) {
      const status = Math.random() < 0.5 ? 500 : 429;
      res
        .status(status)
        .setHeader('retry-after', '1')
        .json({ error: status === 429 ? 'rate_limited' : 'internal', detail: 'injected fault' });
      return;
    }
    next();
  }, delay);
});

const requireWritable = (req, res, next) => {
  if (readOnly) {
    res.status(403).json({ error: 'forbidden', detail: 'live deployment is read only' });
    return;
  }
  next();
};

app.get('/healthz', (_req, res) => {
  res.json({ status: 'ok', database: true, broker: true });
});

app.get('/v1/researchers/:code', (req, res) => {
  const researcher = researchers.get(req.params.code);
  if (!researcher) {
    res.status(404).json({ error: 'not_found', detail: `researcher ${req.params.code}` });
    return;
  }
  res.json(researcher);
});

app.post('/v1/researchers/verify', (req, res) => {
  const { code, service } = req.body ?? {};
  if (typeof code !== 'string' || typeof service !== 'string') {
    res.status(400).json({ error: 'invalid_request', detail: 'code and service are required' });
    return;
  }
  const researcher = researchers.get(code);
  if (!researcher) {
    res.json({ valid: false, reason: 'unknown' });
    return;
  }
  if (researcher.status !== 'active') {
    res.json({ valid: false, reason: 'defunct' });
    return;
  }
  if (!researcher.experiments.includes(service)) {
    res.json({ valid: false, reason: 'not_permitted' });
    return;
  }
  res.json({ valid: true, reason: null });
});

app.get('/v1/targets', (req, res) => {
  const { category } = req.query;
  let list = [...targets.values()];
  if (typeof category === 'string' && category.length > 0) {
    list = list.filter((t) => t.category === category);
  }
  res.json(list);
});

app.get('/v1/targets/:id', (req, res) => {
  const target = targets.get(req.params.id);
  if (!target) {
    res.status(404).json({ error: 'not_found', detail: req.params.id });
    return;
  }
  res.json(target);
});

app.get('/v1/alert-limits/:service', (req, res) => {
  const section = alertLimits[req.params.service];
  if (!section) {
    res.status(404).json({ error: 'not_found', detail: req.params.service });
    return;
  }
  res.json(
    Object.entries(section).map(([key, value]) => ({
      key,
      value,
      unit: unitForKey(key),
    })),
  );
});

app.get('/v1/backlog/:service/streams', (req, res) => {
  res.json({
    telemetry: [],
    state: [],
    events: [],
    earliest_ts: null,
    latest_ts: null,
  });
});

app.get('/v1/backlog/:service.csv', (_req, res) => {
  res.status(400).json({ error: 'invalid_request', detail: 'mock API records no backlog' });
});

app.post('/v1/targets', requireWritable, (req, res) => {
  const body = req.body ?? {};
  const valid =
    typeof body.name === 'string' &&
    body.name.length >= 1 &&
    body.name.length <= 64 &&
    Number.isFinite(body.ra_rad) &&
    body.ra_rad >= 0 &&
    body.ra_rad <= Math.PI * 2 &&
    Number.isFinite(body.dec_rad) &&
    body.dec_rad >= -Math.PI / 2 &&
    body.dec_rad <= Math.PI / 2 &&
    Number.isFinite(body.fov_rad) &&
    body.fov_rad >= 0.0005 &&
    body.fov_rad <= 0.05;
  if (!valid) {
    res.status(400).json({ error: 'invalid_request', detail: 'target fields out of range' });
    return;
  }
  const id = `tgt-${Math.random().toString(36).slice(2, 5).padEnd(3, 'x')}`;
  const target = { id, asset_id: null, ...body, category: String(body.category ?? 'field') };
  targets.set(id, target);
  res.status(201).json(target);
});

app.delete('/v1/targets/:id', requireWritable, (req, res) => {
  if (!targets.delete(req.params.id)) {
    res.status(404).json({ error: 'not_found', detail: req.params.id });
    return;
  }
  res.status(204).end();
});

app.get('/docs', (_req, res) => {
  res
    .type('html')
    .send(
      `<!doctype html><html><head><title>Mock ARL API</title></head><body style="font-family:system-ui;background:#0b0f14;color:#d7e0ea;padding:2rem">
       <h1>Mock ARL API</h1>
       <p>Offline stand-in for the ARL API used for local development. Seeded from the exam bundle.</p>
       <ul>
         <li>GET /v1/researchers/{code}</li>
         <li>POST /v1/researchers/verify</li>
         <li>GET /v1/targets</li>
         <li>GET /v1/alert-limits/{service}</li>
         <li>GET /healthz</li>
       </ul>
       <p>${researchers.size} researchers, ${targets.size} targets, ${Object.keys(alertLimits).length} services with limits.</p>
       </body></html>`,
    );
});

app.get('/openapi.json', (_req, res) => {
  res.json({
    openapi: '3.0.0',
    info: { title: 'Mock ARL API', version: '0.1.0' },
    paths: {
      '/v1/researchers/verify': { post: { summary: 'Verify a researcher for a service' } },
      '/v1/targets': { get: { summary: 'List targets' } },
      '/v1/alert-limits/{service}': { get: { summary: 'Alert limits' } },
    },
  });
});

app.use((_req, res) => {
  res.status(404).json({ error: 'not_found', detail: null });
});

const server = app.listen(port, () => {
  console.log(`[mock-api] listening on http://localhost:${port} (docs at /docs)`);
  console.log(
    `[mock-api] seeded ${researchers.size} researchers, ${targets.size} targets from ${seedDir}`,
  );
  if (failRate > 0) console.log(`[mock-api] fault injection: ${failRate * 100}% of requests fail`);
  if (readOnly) console.log('[mock-api] read-only mode (writes return 403)');
  console.log(`[mock-api] uptime started ${new Date(APP_START).toISOString()}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
