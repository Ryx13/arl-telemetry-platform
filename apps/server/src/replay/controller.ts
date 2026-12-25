import type { PlatformAlert, ReplayFrame, ReplayState, ServiceEvent, ViewMode } from '@arl/shared';
import type { Logger } from '../logger';
import type { Platform, ViewOverride } from '../platform';
import type { DataView } from '../core/types';

/**
 * How far back a replay view looks for each entity's newest sample. Everything
 * the dashboard draws at the cursor comes from this window: wide enough that a
 * station reporting every minute is always present, narrow enough that the
 * per-tick SQLite reads stay cheap.
 */
const REPLAY_WINDOW_MS = 15 * 60_000;

/**
 * Where a replay starts when the operator just presses the button.
 *
 * Entering at the oldest row in the database lands the cursor on a moment when
 * one service may not have been publishing yet, and every panel looks broken.
 * The last quarter-hour is a moment all three services were certainly alive.
 */
const DEFAULT_SPAN_MS = 15 * 60_000;

/** Cursor step. Fast enough to feel live, slow enough to be one SQL round-trip. */
const TICK_MS = 500;
/** Frames carry whole snapshots, so they are throttled harder than the cursor. */
const FRAME_MS = 1_000;

/** Playback rates offered by the dashboard, in multiples of real time. */
export const REPLAY_SPEEDS = [1, 5, 20, 60] as const;

export function clampCursor(value: number, fromTs: number, toTs: number): number {
  return Math.min(Math.max(value, fromTs), toTs);
}

/** One line of operator language for an event, for the replay timeline. */
function describeEvent(event: ServiceEvent): string {
  const payload = event.payload;
  const text = (value: unknown, fallback: string): string =>
    typeof value === 'string' && value.length > 0 ? value : fallback;

  let what: string;
  if (event.kind === 'alert') {
    what = `${text(payload.state, 'raised')} ${text(payload.type, 'alert')}`;
  } else if (event.kind === 'scan') {
    what = `${text(payload.event, 'scan')} ${text(payload.target, '')}`.trim();
  } else if (event.kind === 'lightning') {
    const km = typeof payload.distance_km === 'number' ? payload.distance_km.toFixed(1) : null;
    what = km === null ? 'strike detected' : `strike ${km} km`;
  } else {
    what = text(payload.event, event.kind);
  }
  return event.entity === 'global' ? what : `${event.entity} · ${what}`;
}

/**
 * Replay controller.
 *
 * Replay is a *platform* feature: the controller hands the platform a
 * `ViewOverride`, so every service module derives its view model from SQLite at
 * the cursor through exactly the code that serves the live dashboard. Nothing
 * about a module had to change for its view to become replayable.
 *
 * The controller owns the cursor, the transport controls and the decision to
 * fall back to live data; the gateway owns the socket.
 */
export class ReplayController implements ViewOverride {
  /** Socket sinks, attached by the gateway once it exists. */
  onState: (state: ReplayState) => void = () => {};
  onFrame: (frame: ReplayFrame) => void = () => {};

  private state: ReplayState = {
    active: false,
    playing: false,
    speed: 1,
    direction: 1,
    cursorTs: 0,
    fromTs: 0,
    toTs: 0,
    dataFromTs: null,
    dataToTs: null,
  };
  private readonly views = new Map<string, DataView>();
  private timer: NodeJS.Timeout | null = null;
  private lastTickTs = 0;
  private lastFrameTs = 0;

  constructor(
    private readonly platform: Platform,
    private readonly logger: Logger,
  ) {}

  /** Starts the cursor tick. Idempotent; `stop()` leaves the controller reusable. */
  begin(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.platform.setViewOverride(null);
  }

  /**
   * The current transport state, for `platform:hello` and the HTTP surface.
   *
   * While live it refreshes the recorded extent, so a dashboard that has just
   * opened knows how much history the Replay button would scrub.
   */
  current(): ReplayState {
    if (!this.state.active) {
      const extent = this.platform.dataExtent();
      this.state = { ...this.state, dataFromTs: extent.fromTs, dataToTs: extent.toTs };
    }
    return this.state;
  }

  /** Returns a view while replay is active, `null` (live data) otherwise. */
  viewFor(service: string): DataView | null {
    if (!this.state.active) return null;
    const cached = this.views.get(service);
    if (cached) return cached;
    const view = this.platform.replayView(service, this.state.cursorTs, REPLAY_WINDOW_MS);
    this.views.set(service, view);
    return view;
  }

  /** Enters replay over the requested window, paused at the first frame. */
  start(input: { fromTs?: number; toTs?: number } = {}): ReplayState {
    const extent = this.platform.dataExtent();
    const dataFrom = extent.fromTs ?? Date.now();
    const dataTo = extent.toTs ?? Date.now();
    const fromTs = clampCursor(input.fromTs ?? Math.max(dataFrom, dataTo - DEFAULT_SPAN_MS), dataFrom, dataTo);
    const toTs = clampCursor(input.toTs ?? dataTo, fromTs, dataTo);

    this.state = {
      active: true,
      playing: false,
      // A 60x cursor over hours of data is the point of replay; keep the last
      // rate the operator chose across sessions of the same page.
      speed: this.state.speed,
      direction: 1,
      // Enter at the newest instant in the window. "Replay" almost always means
      // "show me what just happened", and a cursor parked on the oldest row has
      // nothing behind it: Rewind was clamped on the first tick and stopped, so
      // the button looked dead. Play forward from here wraps to the window start.
      cursorTs: toTs,
      fromTs,
      toTs,
      dataFromTs: dataFrom,
      dataToTs: dataTo,
    };
    this.views.clear();
    this.platform.setViewOverride(this);
    this.lastTickTs = Date.now();
    this.logger.info('replay started', { fromTs, toTs });
    this.publish(true);
    return this.state;
  }

  play(): ReplayState {
    if (!this.state.active) this.start();
    // At the end of the window, playing forward means starting over.
    const atEnd = this.state.direction === 1 ? this.state.cursorTs >= this.state.toTs : this.state.cursorTs <= this.state.fromTs;
    if (atEnd) this.seekState(this.state.direction === 1 ? this.state.fromTs : this.state.toTs);
    this.state = { ...this.state, playing: true };
    this.lastTickTs = Date.now();
    this.publish(false);
    return this.state;
  }

  pause(): ReplayState {
    if (!this.state.active) return this.state;
    this.state = { ...this.state, playing: false };
    this.publish(true);
    return this.state;
  }

  /** Leaves replay: the dashboards snap back to live data on the next tick. */
  stop(): ReplayState {
    if (!this.state.active) return this.state;
    this.state = { ...this.state, active: false, playing: false };
    this.views.clear();
    this.platform.setViewOverride(null);
    this.logger.info('replay stopped');
    this.publish(true);
    return this.state;
  }

  seek(ts: number): ReplayState {
    if (!this.state.active) return this.state;
    const cursorTs = clampCursor(Number.isFinite(ts) ? ts : this.state.cursorTs, this.state.fromTs, this.state.toTs);
    this.seekState(cursorTs);
    this.publish(true);
    return this.state;
  }

  setSpeed(speed: number): ReplayState {
    if (!this.state.active) return this.state;
    const allowed = REPLAY_SPEEDS.includes(speed as (typeof REPLAY_SPEEDS)[number]) ? speed : 1;
    this.state = { ...this.state, speed: allowed };
    this.lastTickTs = Date.now();
    this.publish(false);
    return this.state;
  }

  setDirection(direction: 1 | -1): ReplayState {
    if (!this.state.active) return this.state;
    this.state = { ...this.state, direction: direction === -1 ? -1 : 1 };
    this.lastTickTs = Date.now();
    this.publish(false);
    return this.state;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private seekState(cursorTs: number): void {
    this.state = { ...this.state, cursorTs };
    // The cached views describe the previous instant; drop them.
    this.views.clear();
  }

  private tick(): void {
    if (!this.state.active || !this.state.playing) return;
    const now = Date.now();
    const delta = (now - this.lastTickTs) * this.state.speed * this.state.direction;
    this.lastTickTs = now;

    const next = this.state.cursorTs + delta;
    const reachedEnd = this.state.direction === 1 ? next >= this.state.toTs : next <= this.state.fromTs;
    const cursorTs = clampCursor(next, this.state.fromTs, this.state.toTs);

    this.seekState(cursorTs);
    if (reachedEnd) this.state = { ...this.state, playing: false };
    this.publish(reachedEnd);
  }

  /**
   * Cursor state every tick; a whole frame (snapshots + alerts as of the
   * cursor) at most once a second, or whenever the cursor jumps.
   */
  private publish(withFrame: boolean): void {
    this.onState(this.state);
    const now = Date.now();
    if (!withFrame && now - this.lastFrameTs < FRAME_MS) return;
    this.lastFrameTs = now;
    this.onFrame(this.frame());
  }

  private frame(): ReplayFrame {
    const snapshots = this.platform.snapshots();
    const alerts: PlatformAlert[] = this.platform.alerts.list({
      includeCleared: true,
      atTs: this.state.active ? this.state.cursorTs : undefined,
      limit: 200,
    });
    return { state: this.state, snapshots, alerts, events: this.eventsAt(this.state.cursorTs) };
  }

  /**
   * What happened in the minute leading up to the cursor.
   *
   * A replay frame without events leaves the operator guessing why a panel
   * changed; the events are the caption. One minute is enough to include the
   * transition that produced what is on screen and short enough to read.
   */
  private eventsAt(cursorTs: number): ReplayFrame['events'] {
    if (!this.state.active || cursorTs <= 0) return [];
    const rows = this.platform.events.between({
      fromTs: cursorTs - 60_000,
      toTs: cursorTs + 1,
      limit: 200,
    });
    // A scan raises one alert per dish, which would bury the scan start it came
    // from. The annunciator already lists the alerts as of this cursor, so the
    // caption prefers the discrete events and falls back to alerts only when
    // nothing else happened.
    const discrete = rows.filter((event) => event.kind !== 'alert');
    const chosen = (discrete.length > 0 ? discrete : rows).slice(-8);
    return chosen.map((event) => ({
      ts: event.ts,
      service: event.service,
      kind: event.kind,
      summary: describeEvent(event),
    }));
  }

  /** Exposed for the API surface: what the dashboard would be told right now. */
  frameNow(): ReplayFrame {
    return this.frame();
  }

  mode(): ViewMode {
    return this.state.active ? 'replay' : 'live';
  }
}
