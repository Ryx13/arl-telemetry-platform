import path from 'node:path';
import { existsSync } from 'node:fs';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { AppConfig } from '../config/env';
import { ACK_REASONS, type AlertActor } from '@arl/shared';
import type { Logger } from '../logger';
import type { Platform } from '../platform';
import type { ArlApiClient } from '../arlapi/client';
import { CommandError, type CommandPipeline } from '../commands/pipeline';
import { SERVICES, serviceDescriptor } from '../services/registry';

export interface AppDeps {
  platform: Platform;
  config: AppConfig;
  logger: Logger;
  api: ArlApiClient;
  commands: CommandPipeline;
}

/** Wraps an async route so a rejected promise becomes a JSON 500. */
function handle(fn: (req: Request, res: Response) => Promise<void> | void) {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = fn(req, res);
      if (result instanceof Promise) result.catch(next);
    } catch (error) {
      next(error);
    }
  };
}

const ATTEMPT_WINDOW_MS = 60_000;
const ATTEMPTS_PER_WINDOW = 30;

/**
 * A fixed window on researcher-code attempts, per address.
 *
 * The code *is* the operator's signature, and a short code is guessable at
 * machine speed; without a limit the verification endpoint is an oracle for
 * the whole register. The window is generous because one operator legitimately
 * verifies a code for every action during a fault storm.
 */
class AttemptWindow {
  private readonly seen = new Map<string, number[]>();

  /** Counts one attempt; false means the caller must be refused. */
  take(key: string, now = Date.now()): boolean {
    const recent = (this.seen.get(key) ?? []).filter((ts) => now - ts < ATTEMPT_WINDOW_MS);
    recent.push(now);
    this.seen.set(key, recent);
    // Keeps the map bounded: a long-running console never holds more than one
    // window of keys per active address.
    if (this.seen.size > 500) {
      for (const [candidate, stamps] of this.seen) {
        if (stamps.every((ts) => now - ts >= ATTEMPT_WINDOW_MS)) this.seen.delete(candidate);
      }
    }
    return recent.length <= ATTEMPTS_PER_WINDOW;
  }
}

export function createApp({ platform, config, logger, api, commands }: AppDeps): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(
    cors({
      origin: config.http.corsOrigins.includes('*') ? true : config.http.corsOrigins,
      credentials: false,
    }),
  );
  app.use(express.json({ limit: '64kb' }));

  const attempts = new AttemptWindow();
  const addressOf = (req: Request): string => req.ip ?? req.socket.remoteAddress ?? 'unknown';

  app.use((req, _res, next) => {
    logger.debug('http', { method: req.method, path: req.path });
    next();
  });

  // -------------------------------------------------------------------------
  // Platform
  // -------------------------------------------------------------------------

  app.get(
    '/api/health',
    handle((_req, res) => {
      res.json({
        ok: true,
        broker: { connected: platform.connected, url: config.mqtt.url },
        api: { baseUrl: config.api.baseUrl },
        database: { file: config.db.file },
        uptimeMs: process.uptime() * 1000,
        now: Date.now(),
      });
    }),
  );

  app.get(
    '/api/services',
    handle((_req, res) => {
      res.json(
        SERVICES.map((service) => {
          const view = platform.view(service.id);
          return {
            ...service,
            registered: Boolean(platform.module(service.id)),
            topologyAvailable: view.topology !== null,
            online: view.stalenessS !== null && view.stalenessS < 300,
            stalenessS: view.stalenessS,
            activeAlerts: view.activeAlertCount(),
          };
        }),
      );
    }),
  );

  app.get(
    '/api/services/:id/raw',
    handle((req, res) => {
      const service = serviceDescriptor(req.params.id ?? '');
      if (!service) {
        res.status(404).json({ error: 'unknown_service' });
        return;
      }
      res.json(platform.rawFeed(service.id));
    }),
  );

  /**
   * A bucketed history for one field of one stream: the charts' only source.
   *
   * The stream and the field are looked up in `$topology` before SQLite sees
   * them, so a hand-written query cannot reach into an arbitrary JSON path.
   */
  app.get(
    '/api/services/:id/series',
    handle((req, res) => {
      const service = serviceDescriptor(req.params.id ?? '');
      if (!service) {
        res.status(404).json({ error: 'unknown_service' });
        return;
      }
      const query = req.query as Record<string, string | undefined>;
      const stream = (query.stream ?? '').trim();
      const field = (query.field ?? '').trim();
      if (stream.length === 0 || field.length === 0) {
        res.status(400).json({ error: 'invalid_request', message: 'stream and field are required.' });
        return;
      }
      const topology = platform.view(service.id).topology;
      const entity = (query.entity ?? '').trim();
      // Several entities can share one stream name (`opg/batteries/power` and
      // `opg/diesel/power`), so the topic segment must be matched as well:
      // otherwise the first `power` stream decides which fields are legal and
      // every other entity's fields are refused as unknown.
      const candidates = (topology?.streams ?? []).filter(
        (spec) => (spec.topic.split('/').pop() ?? '') === stream,
      );
      const declared =
        entity.length > 0
          ? candidates.find((spec) => spec.topic.split('/').includes(entity)) ?? candidates[0]
          : candidates[0];
      const fieldSpec = declared?.fields.find((candidate) => candidate.key === field);
      if (!declared || !fieldSpec) {
        res.status(404).json({
          error: 'unknown_field',
          message: `\`${stream}.${field}\` is not in the ${service.id} topology.`,
        });
        return;
      }
      const clamp = (value: number, low: number, high: number) =>
        Math.min(Math.max(Number.isFinite(value) ? value : low, low), high);
      const minutes = clamp(Number(query.minutes ?? 15), 1, 24 * 60);
      const buckets = clamp(Number(query.buckets ?? 180), 12, 480);
      const toTs = Date.now();
      const series = platform.samples.series({
        service: service.id,
        stream,
        field,
        entity: query.entity && query.entity.length > 0 ? query.entity : undefined,
        fromTs: toTs - minutes * 60_000,
        toTs,
        buckets,
      });
      res.json({
        service: service.id,
        stream,
        field,
        unit: fieldSpec.unit ?? null,
        entity: query.entity ?? null,
        minutes,
        ...series,
      });
    }),
  );

  app.get(
    '/api/ingest',
    handle((_req, res) => {
      res.json(platform.ingestStats());
    }),
  );

  // -------------------------------------------------------------------------
  // ARL API passthrough (catalogue and researcher verification)
  // -------------------------------------------------------------------------

  app.get(
    '/api/targets',
    handle(async (_req, res) => {
      res.json(await api.getTargets());
    }),
  );

  app.post(
    '/api/researchers/verify',
    handle(async (req, res) => {
      const body = (req.body ?? {}) as { code?: unknown; service?: unknown };
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (code.length === 0) {
        res.status(400).json({ error: 'invalid_request', message: 'A researcher code is required.' });
        return;
      }
      if (!attempts.take(addressOf(req))) {
        res.status(429).json({
          error: 'rate_limited',
          message: 'Too many researcher-code attempts from this address; wait a minute.',
        });
        return;
      }
      const service = typeof body.service === 'string' ? body.service : 'rta';
      res.json(await api.verifyResearcher(code, service));
    }),
  );

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  app.get(
    '/api/services/:id/commands',
    handle((req, res) => {
      const service = serviceDescriptor(req.params.id ?? '');
      if (!service) {
        res.status(404).json({ error: 'unknown_service' });
        return;
      }
      res.json(commands.recent(service.id, 25));
    }),
  );

  app.post(
    '/api/services/:id/commands',
    handle(async (req, res) => {
      const service = serviceDescriptor(req.params.id ?? '');
      if (!service) {
        res.status(404).json({ error: 'unknown_service' });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body.entity !== 'string' || typeof body.control !== 'string' || typeof body.researcher !== 'string') {
        res.status(400).json({ error: 'invalid_request', message: 'entity, control and researcher are required.' });
        return;
      }
      try {
        const record = await commands.send({
          service: service.id,
          entity: body.entity,
          control: body.control,
          value: body.value,
          researcher: body.researcher,
          note: typeof body.note === 'string' ? body.note : null,
        });
        res.json(record);
      } catch (error) {
        if (error instanceof CommandError) {
          res.status(error.status).json({ error: error.reason, message: error.message });
          return;
        }
        throw error;
      }
    }),
  );

  app.get(
    '/api/alerts',
    handle((req, res) => {
      const includeCleared = req.query.cleared !== 'false';
      // One service can raise thousands of per-dish alerts during a storm; the
      // annunciator's service filter asks for just that service's page.
      const service = typeof req.query.service === 'string' ? req.query.service.trim() : '';
      if (service.length > 0 && !serviceDescriptor(service)) {
        res.status(404).json({ error: 'unknown_service' });
        return;
      }
      res.json({
        alerts: platform.alerts.list({
          includeCleared,
          limit: 200,
          service: service.length > 0 ? service : undefined,
        }),
        summary: platform.alerts.summary(),
      });
    }),
  );

  /**
   * Alert workflow. Acknowledging and resolving both need a researcher code that
   * the ARL register accepts *for the service that raised the alert*: the code is
   * the operator's signature, so it is verified on every action rather than
   * remembered from an earlier command.
   */
  async function alertActor(
    raw: unknown,
    service: string,
    address: string,
  ): Promise<{ actor: AlertActor } | { message: string }> {
    if (!attempts.take(address)) {
      return { message: 'Too many researcher-code attempts from this address; wait a minute.' };
    }
    const code = typeof raw === 'string' ? raw.trim() : '';
    if (code.length === 0) return { message: 'A researcher code is required.' };
    const verification = await api.verifyResearcher(code, service);
    if (!verification.valid) {
      const reason = verification.reason ?? 'unknown_researcher';
      return { message: ACK_REASONS[reason] ?? 'That researcher code was rejected.' };
    }
    return {
      actor: { code, name: verification.researcher?.name ?? code, source: verification.source },
    };
  }

  app.post(
    '/api/alerts/acknowledge',
    handle(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const key = typeof body.key === 'string' ? body.key : '';
      const alert = key.length > 0 ? platform.alerts.get(key) : null;
      if (!alert) {
        res.status(404).json({ error: 'unknown_alert', message: 'That alert is not in the annunciator.' });
        return;
      }
      const gate = await alertActor(body.researcher, alert.service, addressOf(req));
      if ('message' in gate) {
        res.status(400).json({ error: 'researcher_rejected', message: gate.message });
        return;
      }
      const note = typeof body.note === 'string' && body.note.trim().length > 0 ? body.note.trim() : null;
      res.json(platform.acknowledgeAlert(key, gate.actor, note));
    }),
  );

  app.post(
    '/api/alerts/resolve',
    handle(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const key = typeof body.key === 'string' ? body.key : '';
      const alert = key.length > 0 ? platform.alerts.get(key) : null;
      if (!alert) {
        res.status(404).json({ error: 'unknown_alert', message: 'That alert is not in the annunciator.' });
        return;
      }
      const note = typeof body.note === 'string' ? body.note.trim() : '';
      if (note.length < 3) {
        res.status(400).json({ error: 'cause_required', message: 'Record the cause before resolving this alert.' });
        return;
      }
      // Acknowledge first, then resolve: the brief requires the explicit
      // acknowledgement of a named researcher, and a resolve that invents one
      // would put a signature in the audit trail that nobody gave.
      if (alert.ackTs === null) {
        res.status(409).json({
          error: 'not_acknowledged',
          message: 'Acknowledge this alert before resolving it.',
        });
        return;
      }
      const gate = await alertActor(body.researcher, alert.service, addressOf(req));
      if ('message' in gate) {
        res.status(400).json({ error: 'researcher_rejected', message: gate.message });
        return;
      }
      const resolved = platform.resolveAlert(key, gate.actor, note, alert.cause);
      if (!resolved) {
        res.status(409).json({ error: 'not_acknowledged', message: 'Acknowledge this alert before resolving it.' });
        return;
      }
      res.json(resolved);
    }),
  );

  // -------------------------------------------------------------------------
  // Static client (single-port deployment)
  // -------------------------------------------------------------------------

  // `__dirname` is apps/server/src/http, so the client build lives three levels up.
  const clientDir = path.resolve(__dirname, '../../../web/dist');
  if (existsSync(clientDir)) {
    app.use(express.static(clientDir));
    app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(clientDir, 'index.html')));
  }

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
    logger.error('http failure', { error: error.message });
    res.status(500).json({ error: 'internal_error', message: error.message });
  });

  return app;
}
