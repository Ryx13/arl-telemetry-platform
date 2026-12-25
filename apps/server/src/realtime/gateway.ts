import type { Server } from 'socket.io';
import type { AlertSummary, CommandRecord, IngestStats, PlatformAlert, ServiceSnapshot } from '@arl/shared';
import type { Logger } from '../logger';
import type { Platform } from '../platform';
import type { ReplayController } from '../replay/controller';
import { SERVICES } from '../services/registry';

/** One snapshot of everything the operator dashboard needs. */
interface BroadcastPayload {
  snapshots: ServiceSnapshot[];
  ingest: IngestStats;
}

/**
 * Socket.IO fan-out.
 *
 * The dashboard is a read-mostly view of the platform, so the gateway pushes a
 * coherent snapshot on a fixed tick instead of streaming every MQTT message to
 * the browser: 100 dishes at 1 Hz would otherwise flood the socket. Raw
 * topology-driven feeds are opt-in per client and per service.
 */
export class RealtimeGateway {
  private timer: NodeJS.Timeout | null = null;
  private alertsFlush: NodeJS.Timeout | null = null;
  private readonly rawSubscriptions = new Map<string, Set<string>>();
  private lastSnapshots = new Map<string, string>();

  constructor(
    private readonly io: Server,
    private readonly platform: Platform,
    private readonly replay: ReplayController,
    private readonly logger: Logger,
  ) {}

  start(): void {
    // Replay pushes the cursor and the frames; the gateway only owns the socket.
    this.replay.onState = (state) => this.io.emit('replay:state', state);
    this.replay.onFrame = (frame) => this.io.emit('replay:frame', frame);

    this.io.on('connection', (socket) => {
      this.rawSubscriptions.set(socket.id, new Set());

      socket.emit('platform:hello', {
        services: SERVICES,
        snapshots: this.collectSnapshots(),
        alerts: this.platform.alerts.list({ includeCleared: true, limit: 200 }),
        alertSummary: this.platform.alerts.summary(),
        ingest: this.platform.ingestStats(),
        replay: this.replayState(),
        serverTime: Date.now(),
      });

      socket.on('raw:subscribe', (payload: { service?: string }) => {
        const service = payload?.service;
        if (!service) return;
        this.rawSubscriptions.get(socket.id)?.add(service);
        // Answer at once rather than waiting for the next tick, so a refresh or
        // a tab switch paints immediately.
        socket.emit('service:raw', this.platform.rawFeed(service));
      });
      socket.on('raw:unsubscribe', (payload: { service?: string }) => {
        if (payload?.service) this.rawSubscriptions.get(socket.id)?.delete(payload.service);
      });
      socket.on('replay:start', (payload: { fromTs?: number; toTs?: number } | undefined) =>
        this.replay.start(payload ?? {}),
      );
      socket.on('replay:play', () => this.replay.play());
      socket.on('replay:pause', () => this.replay.pause());
      socket.on('replay:stop', () => this.replay.stop());
      socket.on('replay:seek', (payload: { ts?: number } | undefined) =>
        this.replay.seek(Number(payload?.ts)),
      );
      socket.on('replay:speed', (payload: { speed?: number } | undefined) =>
        this.replay.setSpeed(Number(payload?.speed)),
      );
      socket.on('replay:direction', (payload: { direction?: number } | undefined) =>
        this.replay.setDirection(payload?.direction === -1 ? -1 : 1),
      );

      socket.on('disconnect', () => {
        this.rawSubscriptions.delete(socket.id);
      });
    });

    this.platform.bus.on('alert', (alert: PlatformAlert) => {
      this.io.emit('alert:update', alert);
      // A scan raises one alert per dish per second. Re-reading the 200-row page
      // (and its audit trail) for each of those would be ~200 queries per event;
      // the list is coalesced instead, so clients still see it within a frame.
      this.scheduleAlertList();
    });

    this.platform.bus.on('alerts', (payload: { alerts: PlatformAlert[]; summary: AlertSummary }) => {
      this.io.emit('alerts:list', payload);
    });

    // Control feedback: sent, refused, blocked, in progress or completed.
    this.platform.bus.on('command', (record: CommandRecord) => {
      this.io.emit('command:update', record);
    });

    this.timer = setInterval(() => this.tick(), 1_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.alertsFlush) clearTimeout(this.alertsFlush);
  }

  /** Sends the current alert page at most once per 250 ms. */
  private scheduleAlertList(): void {
    if (this.alertsFlush) return;
    this.alertsFlush = setTimeout(() => {
      this.alertsFlush = null;
      if (this.io.engine.clientsCount === 0) return;
      this.io.emit('alerts:list', {
        alerts: this.platform.alerts.list({ includeCleared: true, limit: 200 }),
        summary: this.platform.alerts.summary(),
      });
    }, 250);
    this.alertsFlush.unref?.();
  }

  private tick(): void {
    if (this.io.engine.clientsCount === 0) return;
    const payload = this.broadcastPayload();

    for (const snapshot of payload.snapshots) {
      // Skip snapshots that did not change: replay at rest, or an idle service.
      const encoded = JSON.stringify(snapshot);
      if (this.lastSnapshots.get(snapshot.service) === encoded) continue;
      this.lastSnapshots.set(snapshot.service, encoded);
      this.io.emit('service:snapshot', snapshot);
    }
    this.io.emit('ingest:stats', payload.ingest);

    for (const [socketId, services] of this.rawSubscriptions) {
      if (services.size === 0) continue;
      const socket = this.io.sockets.sockets.get(socketId);
      if (!socket) continue;
      for (const service of services) socket.emit('service:raw', this.platform.rawFeed(service));
    }
  }

  private collectSnapshots(): ServiceSnapshot[] {
    return this.platform.snapshots();
  }

  private broadcastPayload(): BroadcastPayload {
    return { snapshots: this.collectSnapshots(), ingest: this.platform.ingestStats() };
  }

  private replayState() {
    return this.replay.current();
  }

  /** Emits a notice to every client (used by controls and replay failures). */
  notice(level: 'info' | 'warning' | 'error', message: string): void {
    this.logger.debug('notice', { level, message });
    this.io.emit('platform:notice', { level, message, ts: Date.now() });
  }
}
