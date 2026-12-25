import { io, type Socket } from 'socket.io-client';
import { useSyncExternalStore } from 'react';
import type {
  AlertSummary,
  CommandRecord,
  IngestStats,
  PlatformAlert,
  RawFeed,
  ReplayFrame,
  ReplayState,
  ServiceDescriptor,
  ServiceSnapshot,
} from '@arl/shared';
import { api } from './api';

export type ConnectionStatus = 'connecting' | 'online' | 'offline';

export interface Notice {
  level: 'info' | 'warning' | 'error';
  message: string;
  ts: number;
}

export interface ConsoleState {
  status: ConnectionStatus;
  /**
   * A request to show a service, raised by an alert's "open controls".
   * The tab itself stays local to `App`, so this is a nudge, not the tab value.
   */
  focusRequest: { service: string; toControls: boolean; at: number } | null;
  services: ServiceDescriptor[];
  snapshots: Record<string, ServiceSnapshot>;
  raw: Record<string, RawFeed>;
  ingest: IngestStats | null;
  alerts: PlatformAlert[];
  alertSummary: AlertSummary | null;
  replay: ReplayState | null;
  /** Events inside the minute before the replay cursor: the frame's caption. */
  replayEvents: ReplayFrame['events'];
  lastCommand: CommandRecord | null;
  /** Newest first, at most 20. Seeded from the API, kept current by the socket. */
  commands: CommandRecord[];
  notices: Notice[];
  serverTime: number;
}

const initialState: ConsoleState = {
  status: 'connecting',
  focusRequest: null,
  services: [],
  snapshots: {},
  raw: {},
  ingest: null,
  alerts: [],
  alertSummary: null,
  replay: null,
  replayEvents: [],
  lastCommand: null,
  commands: [],
  notices: [],
  serverTime: Date.now(),
};

/**
 * The single source of browser-side truth.
 *
 * Socket.IO pushes whole snapshots rather than deltas, so the store simply
 * replaces a service's snapshot: no merge logic, no ordering bugs, and a
 * dropped frame is corrected by the next tick.
 */
class ConsoleStore {
  private state: ConsoleState = initialState;
  private readonly listeners = new Set<() => void>();
  private socket: Socket | null = null;
  private readonly rawSubscriptions = new Set<string>();

  getState = (): ConsoleState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Replaces one alert in place. The annunciator calls this with the response
   * of an acknowledge/resolve so the panel is correct even if the socket hiccups.
   */
  applyAlert = (alert: PlatformAlert): void => {
    const alerts = this.state.alerts.some((candidate) => candidate.key === alert.key)
      ? this.state.alerts.map((candidate) => (candidate.key === alert.key ? alert : candidate))
      : [alert, ...this.state.alerts];
    this.set({ alerts });
  };

  connect(): void {
    if (this.socket) return;
    // Start on the polling transport: the HTTP handshake succeeds through a dev
    // proxy immediately, then Socket.IO upgrades to WebSocket. Asking for
    // WebSocket first costs seconds when the upgrade is the part that is broken.
    this.socket = io({
      path: '/socket.io',
      transports: ['polling', 'websocket'],
      reconnectionDelay: 500,
      reconnectionDelayMax: 2_000,
    });

    this.socket.on('connect', () => {
      this.set({ status: 'online' });
      // Re-apply raw subscriptions on every (re)connect: the server forgets them
      // when the socket drops, and a silent empty panel is the worst failure mode.
      for (const service of this.rawSubscriptions) this.socket?.emit('raw:subscribe', { service });
    });
    this.socket.on('disconnect', () => this.set({ status: 'offline' }));
    this.socket.on('connect_error', () => this.set({ status: 'offline' }));

    this.socket.on('platform:hello', (payload) => {
      const snapshots: Record<string, ServiceSnapshot> = {};
      for (const snapshot of payload.snapshots) snapshots[snapshot.service] = snapshot;
      this.set({
        services: payload.services,
        snapshots,
        alerts: payload.alerts,
        alertSummary: payload.alertSummary,
        ingest: payload.ingest,
        replay: payload.replay,
        replayEvents: [],
        serverTime: payload.serverTime,
      });
    });

    this.socket.on('service:snapshot', (snapshot) => {
      this.set({ snapshots: { ...this.state.snapshots, [snapshot.service]: snapshot } });
    });

    this.socket.on('service:raw', (feed) => {
      this.set({ raw: { ...this.state.raw, [feed.service]: feed } });
    });

    this.socket.on('ingest:stats', (ingest) => this.set({ ingest }));

    this.socket.on('alerts:list', (payload) => {
      this.set({ alerts: payload.alerts, alertSummary: payload.summary });
    });

    this.socket.on('alert:update', (alert: PlatformAlert) => this.applyAlert(alert));

    this.socket.on('replay:state', (replay: ReplayState) => this.set({ replay }));

    this.socket.on('replay:frame', (frame: ReplayFrame) => {
      const snapshots: Record<string, ServiceSnapshot> = {};
      for (const snapshot of frame.snapshots) snapshots[snapshot.service] = snapshot;
      this.set({ replay: frame.state, snapshots, alerts: frame.alerts, replayEvents: frame.events });
    });

    this.socket.on('command:update', (record: CommandRecord) => {
      const known = this.state.commands.some((candidate) => candidate.commandId === record.commandId);
      const commands = known
        ? this.state.commands.map((candidate) => (candidate.commandId === record.commandId ? record : candidate))
        : [record, ...this.state.commands].slice(0, 20);
      this.set({ lastCommand: record, commands });
    });

    this.socket.on('platform:notice', (notice: Notice) => {
      this.set({ notices: [notice, ...this.state.notices].slice(0, 6) });
    });
  }

  disconnect(): void {
    this.socket?.close();
    this.socket = null;
    this.set({ status: 'offline' });
  }

  subscribeRaw(service: string): void {
    this.rawSubscriptions.add(service);
    if (this.socket?.connected) this.socket.emit('raw:subscribe', { service });
  }

  unsubscribeRaw(service: string): void {
    this.rawSubscriptions.delete(service);
    if (this.socket?.connected) this.socket.emit('raw:unsubscribe', { service });
  }

  /**
   * Replay transport. The server owns the cursor and answers with `replay:state`
   * and `replay:frame`, so the controls never have to predict an outcome.
   */
  replay(action: 'start' | 'play' | 'pause' | 'stop'): void {
    if (!this.socket) return;
    if (action === 'start') this.socket.emit('replay:start', {});
    else this.socket.emit(`replay:${action}`);
  }

  /**
   * Replays a chosen period. The server clamps to the recorded extent, so a
   * range that reaches past the newest sample still starts inside the data.
   */
  replayRange(fromTs: number, toTs: number): void {
    this.socket?.emit('replay:start', { fromTs, toTs });
  }

  /** Switches the visible service, optionally scrolling to its control surface. */
  focusService(service: string, toControls = false): void {
    this.set({ focusRequest: { service, toControls, at: Date.now() } });
    if (!toControls || typeof document === 'undefined') return;
    // The panel for the chosen service only exists after React has painted it.
    setTimeout(() => {
      document.getElementById('control-console')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 80);
  }

  replaySeek(ts: number): void {
    this.socket?.emit('replay:seek', { ts });
  }

  replaySpeed(speed: number): void {
    this.socket?.emit('replay:speed', { speed });
  }

  replayDirection(direction: 1 | -1): void {
    this.socket?.emit('replay:direction', { direction });
  }

  /**
   * First-paint fallback: pull the current feed over HTTP as well as subscribing
   * to the socket. A page refresh then renders the last known data instantly
   * instead of showing an empty panel until the next broadcast tick.
   */
  async loadRaw(service: string): Promise<void> {
    if (this.state.raw[service]) return;
    try {
      const feed = await api.get<RawFeed>(`/api/services/${service}/raw`);
      if (this.state.raw[service]) return; // the socket won the race
      this.set({ raw: { ...this.state.raw, [service]: feed } });
    } catch {
      // Recovery is not needed: the socket feed is the primary path.
    }
  }

  /** Seeds the control log from the audit trail, then the socket keeps it live. */
  async loadCommands(service: string): Promise<void> {
    try {
      const records = await api.get<CommandRecord[]>(`/api/services/${service}/commands`);
      if (records.length === 0) return;
      const byId = new Map<string, CommandRecord>();
      for (const record of records) byId.set(record.commandId, record);
      for (const record of this.state.commands) if (!byId.has(record.commandId)) byId.set(record.commandId, record);
      const commands = [...byId.values()].sort((left, right) => right.sentTs - left.sentTs).slice(0, 20);
      this.set({ commands, lastCommand: this.state.lastCommand ?? commands[0] ?? null });
    } catch {
      // The socket is the primary path; a missing history is not an error.
    }
  }

  dismissNotice(ts: number): void {
    this.set({ notices: this.state.notices.filter((notice) => notice.ts !== ts) });
  }

  /** Command feedback is shown once per command and then cleared by the caller. */
  clearCommand(): void {
    if (this.state.lastCommand) this.set({ lastCommand: null });
  }

  private set(patch: Partial<ConsoleState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}

export const consoleStore = new ConsoleStore();

export function useConsole(): ConsoleState {
  return useSyncExternalStore(consoleStore.subscribe, consoleStore.getState, consoleStore.getState);
}
