/**
 * Contract shared by the platform server and the browser client.
 *
 * Everything here is transport-shaped: MQTT envelopes as the ARL services
 * publish them, the `$topology` document that describes a service, and the
 * view models the platform derives from them.
 */

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

export const IMPLEMENTED_SERVICES = ['rta', 'lwm', 'opg'] as const;
export type ServiceId = (typeof IMPLEMENTED_SERVICES)[number];

/** Alerts raised by the platform itself (broker loss, telemetry gaps, ...). */
export const PLATFORM_SERVICE = 'platform';

export interface ServiceDescriptor {
  id: ServiceId;
  name: string;
  shortName: string;
  description: string;
  /** Topic prefix the service publishes under, e.g. `arl/rta`. */
  topicRoot: string;
  accent: string;
}

// ---------------------------------------------------------------------------
// MQTT envelopes (see each service specification, "Message conventions")
// ---------------------------------------------------------------------------

export interface TelemetryEnvelope {
  v: number;
  /** Simulated time of the measurement, Unix milliseconds. */
  ts: number;
  /** Per-topic sequence number; gaps reveal lost messages. */
  seq: number;
  entity: string;
  [field: string]: unknown;
}

export interface StateEnvelope {
  v: number;
  ts: number;
  entity: string;
  item: string;
  value: unknown;
}

export type AlertSeverity = 'info' | 'warning' | 'critical';
export type AlertCondition = 'raised' | 'cleared';

export interface ServiceAlertEvent {
  v: number;
  ts: number;
  seq?: number;
  entity: string;
  alert_id: string;
  type: string;
  severity: AlertSeverity;
  state: AlertCondition;
  value?: number | null;
  limit?: number | null;
  unit?: string | null;
  message?: string | null;
  metadata?: Record<string, unknown> | null;
}

export type AckState = 'accepted' | 'rejected' | 'in_progress' | 'completed' | 'failed';

export interface CommandAck {
  v: number;
  ts: number;
  command_id: string;
  target: string;
  control: string;
  researcher: string;
  state: AckState;
  progress: number | null;
  reason: string | null;
  detail: string | null;
}

/** Reasons the ARL services give for rejecting or failing a command. */
export const ACK_REASONS: Record<string, string> = {
  controls_disabled: 'Controls are disabled on this deployment',
  malformed: 'Command payload was malformed',
  unknown_control: 'Unknown control for this entity',
  unknown_target: 'Unknown entity',
  unknown_researcher: 'Researcher code is not registered',
  invalid_code: 'Researcher code is not in the register format',
  researcher_defunct: 'Researcher is defunct',
  researcher_not_permitted: 'Researcher has no access to this service',
  api_unavailable: 'ARL API unavailable, researcher could not be verified',
  invalid_value: 'Value outside the control range',
  precondition_failed: 'Precondition failed',
  busy: 'Target is already running a long command',
  replay_active: 'Replay is running: leave replay to send a command',
  // Reasons the services raise themselves; the operator reads these on the
  // command log, so they say what happened rather than naming a code.
  target_below_horizon: 'The target is below the 15° horizon limit',
  scanning: 'The sub-array is scanning',
  already_running: 'A scan is already running',
  not_running: 'No scan is running',
  limit_reached: 'The service is already at its sub-array limit',
  stowed: 'The dish is stowed',
  faulted: 'The dish has a fault',
  fault: 'The device reported a fault',
  timeout: 'The command timed out',
  interrupted: 'The command was interrupted',
};

// ---------------------------------------------------------------------------
// $topology
// ---------------------------------------------------------------------------

export type FieldType = 'float' | 'integer' | 'bool' | 'enum' | 'string' | 'timestamp' | 'object' | 'array';

export interface FieldSpec {
  key: string;
  type: FieldType;
  unit?: string | null;
  values?: string[];
}

export interface StreamSpec {
  /** May contain `+` wildcards, e.g. `arl/lwm/+/telemetry/weather`. */
  topic: string;
  entity_kinds?: string[];
  period_s?: number;
  fields: FieldSpec[];
}

export interface StateSpec {
  topic: string;
  type: FieldType;
  unit?: string | null;
}

export interface ControlSpec {
  topic: string;
  entity_kinds?: string[];
  value: {
    type: FieldType;
    min?: number;
    max?: number;
    unit?: string | null;
    values?: string[];
    fields?: FieldSpec[];
  };
}

export interface EntitySpec {
  id: string;
  kind: string;
  lat?: number;
  lon?: number;
  row?: number;
  col?: number;
  [key: string]: unknown;
}

export interface ServiceTopology {
  v: number;
  service: string;
  version: string;
  entities: EntitySpec[];
  streams: StreamSpec[];
  state: StateSpec[];
  events: { topic: string }[];
  controls: ControlSpec[];
}

// ---------------------------------------------------------------------------
// Ingested records
// ---------------------------------------------------------------------------

export interface Sample {
  service: string;
  entity: string;
  stream: string;
  ts: number;
  seq: number;
  data: Record<string, unknown>;
  backfill: boolean;
}

export interface StateChange {
  service: string;
  entity: string;
  item: string;
  ts: number;
  value: unknown;
}

export interface ServiceEvent {
  service: string;
  kind: string;
  entity: string;
  ts: number;
  seq: number | null;
  payload: Record<string, unknown>;
}

export interface IngestStats {
  connected: boolean;
  broker: string;
  received: number;
  written: number;
  dropped: number;
  parseErrors: number;
  sequenceGaps: number;
  queueDepth: number;
  lastMessageTs: number | null;
  messagesPerSecond: number;
  uptimeMs: number;
}

// ---------------------------------------------------------------------------
// Alerts (platform-side lifecycle on top of the service alert condition)
// ---------------------------------------------------------------------------

export type AlertHandling = 'unacknowledged' | 'acknowledged' | 'resolved';

export interface AlertActor {
  code: string;
  name: string;
  /** `arl-api` when the register confirmed it, `cached` when served from cache. */
  source?: string;
}

export interface AlertAuditEntry {
  ts: number;
  action: 'raised' | 'escalated' | 'cleared' | 'acknowledged' | 'resolved' | 'reopened' | 'note';
  actor: AlertActor | null;
  note: string | null;
  detail?: string | null;
}

export interface PlatformAlert {
  /** `${service}:${alert_id}` -- stable across escalations and re-raises. */
  key: string;
  alertId: string;
  service: string;
  entity: string;
  type: string;
  severity: AlertSeverity;
  condition: AlertCondition;
  handling: AlertHandling;
  message: string;
  /** What caused the alert, in the researcher's words: value/limit + metadata. */
  cause: string;
  value: number | null;
  limit: number | null;
  unit: string | null;
  metadata: Record<string, unknown> | null;
  raisedTs: number;
  clearedTs: number | null;
  ackTs: number | null;
  ackBy: AlertActor | null;
  ackNote: string | null;
  resolvedTs: number | null;
  resolvedBy: AlertActor | null;
  resolveNote: string | null;
  audit: AlertAuditEntry[];
}

export interface AlertSummary {
  total: number;
  unacknowledged: number;
  acknowledged: number;
  resolved: number;
  /** Conditions the service is reporting right now (unresolved and not cleared). */
  raised: number;
  critical: number;
  warning: number;
  info: number;
  byService: Record<string, number>;
  /** Raised conditions per service, the figure the operator pills show. */
  byServiceRaised: Record<string, number>;
}

// ---------------------------------------------------------------------------
// Researcher identity (there is no sign-in: the operator identifies once)
// ---------------------------------------------------------------------------

export interface Researcher {
  code: string;
  name: string;
  experiments: string[];
  status: 'active' | 'defunct' | string;
}

export interface ResearcherVerification {
  code: string;
  valid: boolean;
  reason: string | null;
  researcher: Researcher | null;
  service: string | null;
  checkedTs: number;
  source: 'api' | 'cache' | 'unavailable' | 'local';
}

export interface Target {
  id: string;
  name: string;
  ra_rad: number;
  dec_rad: number;
  fov_rad: number;
  category: string;
  asset_id?: string | null;
}

export interface AlertLimit {
  key: string;
  value: number;
  unit: string | null;
}

// ---------------------------------------------------------------------------
// Service snapshots consumed by the browser
// ---------------------------------------------------------------------------

export type ViewMode = 'live' | 'replay';

export interface SeriesPoint {
  ts: number;
  value: number | null;
  /** Optional second measure, e.g. a per-site breakdown or a limit line. */
  min?: number | null;
  max?: number | null;
}

export interface ServiceSnapshotBase {
  service: string;
  mode: ViewMode;
  /** Time the snapshot describes: wall clock live, cursor in replay. */
  ts: number;
  generatedAt: number;
  online: boolean;
  /** Latest telemetry timestamp seen for the service. */
  lastSampleTs: number | null;
  /** Seconds since the last telemetry; null when nothing has arrived. */
  stalenessS: number | null;
  activeAlerts: number;
  /** Free-form derived metrics rendered as tiles by the generic shell. */
  metrics: DerivedMetric[];
}

export interface DerivedMetric {
  key: string;
  label: string;
  value: string;
  unit?: string;
  /** Higher is better / lower is better / neutral -- drives colouring. */
  intent?: 'good' | 'warn' | 'bad' | 'neutral';
  hint?: string;
}

export interface RtaDishView {
  id: string;
  row: number;
  col: number;
  lat: number | null;
  lon: number | null;
  status: boolean;
  enabled: boolean;
  stowed: boolean;
  subarray: string;
  temperatureK: number | null;
  powerW: number | null;
  systemTemperatureK: number | null;
  elevationRad: number | null;
  azimuthRad: number | null;
  faultCode: string;
  lastSeenTs: number | null;
  scanProgress: number | null;
  scanId: string | null;
  meanSnrDb: number | null;
}

export interface RtaSubarrayView {
  id: string;
  members: string[];
  scanState: string;
  scanId: string | null;
  target: string | null;
  targetLabel: string;
  observationFrequencyHz: number | null;
  nextScanTs: number | null;
  progress: number;
  samples: number;
  meanSnrDb: number | null;
  expectedDurationS: number | null;
  startedTs: number | null;
  imageCoveragePct: number;
  gridSize: number | null;
  bandHz: number | null;
}

export interface RtaScanImage {
  scanId: string;
  subarray: string;
  gridSize: number;
  fovRad: number;
  bandHz: number | null;
  samples: number;
  coveragePct: number;
  /** Row-major grid of brightness values, null where no sample landed. */
  pixels: (number | null)[];
  /** Robust colour range after outlier rejection (2nd/98th percentile). */
  scale: { min: number; max: number };
  updatedTs: number;
}

export interface RtaSnapshot extends ServiceSnapshotBase {
  service: 'rta';
  dishes: RtaDishView[];
  subarrays: RtaSubarrayView[];
  windStow: boolean;
  activeDishes: number;
  minActiveDishes: number;
  faultCounts: Record<string, number>;
  temperatureHistogram: { bucket: string; count: number }[];
  observedTargets: { target: string; scans: number; lastTs: number }[];
  image: RtaScanImage | null;
  recentScans: {
    scanId: string;
    subarray: string;
    event: string;
    ts: number;
    target: string | null;
    progress: number;
    reason: string | null;
  }[];
}

export interface LwmSiteView {
  id: string;
  lat: number | null;
  lon: number | null;
  enabled: boolean;
  sampleIntervalS: number | null;
  lastCalibrationTs: number | null;
  lastSeenTs: number | null;
  stale: boolean;
  status: boolean | null;
  temperatureK: number | null;
  humidityPct: number | null;
  pressureHpa: number | null;
  windSpeedMs: number | null;
  windGustMs: number | null;
  windDirectionRad: number | null;
  rainfallMm: number | null;
  irradianceWm2: number | null;
  batteryV: number | null;
  lightningStrikes: number | null;
  backfill: boolean;
  soilingRatio: number | null;
  referenceIrradianceWm2: number | null;
  exposedIrradianceWm2: number | null;
  panLevelMm: number | null;
  evaporationMm: number | null;
  turbulenceIntensity: number | null;
  sonicTemperatureK: number | null;
  /** Sonic anemometer vector components: the cross-wind structure a scalar speed hides. */
  windUMs: number | null;
  windVMs: number | null;
  windWMs: number | null;
  gustFactor: number | null;
  directionStdRad: number | null;
}

export interface LwmSnapshot extends ServiceSnapshotBase {
  service: 'lwm';
  sites: LwmSiteView[];
  activeSites: number;
  nearestStrikeKm: number | null;
  strikesLastMin: number;
  regional: {
    temperatureMeanK: number | null;
    pressureMeanHpa: number | null;
    pressureSpreadHpa: number | null;
    rainLastHourMm: number;
    windMeanMs: number | null;
    gustMaxMs: number | null;
    coldestSite: string | null;
    warmestSite: string | null;
    wettestSite: string | null;
  };
  /** Pressure field used by the regional weather map (idr/interpolated grid). */
  map: {
    bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number };
    nodes: { id: string; lat: number; lon: number; value: number | null }[];
    metric: 'pressure_hpa' | 'temperature_k';
  };
  soiling: {
    siteId: string;
    ratio: number | null;
    cleanReference: number | null;
    lossPct: number | null;
    lastCleaningTs: number | null;
  } | null;
  pan: {
    siteId: string;
    levelMm: number | null;
    evaporationMm: number | null;
    lastRefillTs: number | null;
    daysToEmpty: number | null;
  } | null;
  lightning: { ts: number; distanceKm: number; bearingRad: number; detectedBy: string[] }[];
  recentEvents: { ts: number; kind: string; summary: string }[];
}

export interface OpgSnapshot extends ServiceSnapshotBase {
  service: 'opg';
  supplyMode: string;
  totalGenerationW: number | null;
  totalLoadW: number | null;
  generationPriority: string;
  loadShed: boolean;
  solar: {
    enabled: boolean;
    outputW: number | null;
    irradianceWm2: number | null;
    panelTemperatureK: number | null;
    inverterStatus: string;
    expectedW: number | null;
    performanceRatio: number | null;
  };
  batteries: {
    socPct: number | null;
    powerW: number | null;
    temperatureK: number | null;
    healthPct: number | null;
    reservePct: number | null;
    autonomyHours: number | null;
  };
  diesel: {
    fuelPct: number | null;
    fuelLitres: number | null;
    outputW: number | null;
    status: string;
    runtimeH: number | null;
    hoursToEmpty: number | null;
    nextRefuelTs: number | null;
  };
  balance: {
    unservedW: number;
    renewableSharePct: number | null;
    loadCoveragePct: number | null;
    batteryFlow: 'charging' | 'discharging' | 'idle';
  };
  refuels: { ts: number; litres: number; fuelLevelPct: number | null }[];
  recentEvents: { ts: number; kind: string; summary: string }[];
}

export type ServiceSnapshot = RtaSnapshot | LwmSnapshot | OpgSnapshot;

// ---------------------------------------------------------------------------
// Generic (topology driven) feed
// ---------------------------------------------------------------------------

/**
 * A stream as described by `$topology`, joined with the newest values the
 * platform has ingested. No service-specific code produces this, which is why
 * every service gets a useful view from the moment it publishes a topology.
 */
export interface RawStreamView {
  stream: string;
  periodS: number | null;
  fields: FieldSpec[];
  rows: { entity: string; ts: number; seq: number; backfill: boolean; values: Record<string, unknown> }[];
}

export interface RawFeed {
  service: string;
  mode: ViewMode;
  ts: number;
  topologyAvailable: boolean;
  version: string | null;
  streams: RawStreamView[];
  state: { entity: string; item: string; ts: number; value: unknown }[];
  events: { ts: number; kind: string; entity: string; payload: Record<string, unknown> }[];
}

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

export interface ReplayState {
  active: boolean;
  playing: boolean;
  /** Playback rate multiplier; 1 is real time. */
  speed: number;
  direction: 1 | -1;
  cursorTs: number;
  fromTs: number;
  toTs: number;
  /** Extent of the data available to scrub, independent of the selection. */
  dataFromTs: number | null;
  dataToTs: number | null;
}

export interface ReplayFrame {
  state: ReplayState;
  snapshots: ServiceSnapshot[];
  alerts: PlatformAlert[];
  events: { ts: number; service: string; kind: string; summary: string }[];
}

export interface TimelineMarker {
  ts: number;
  service: string;
  kind: 'alert' | 'event';
  severity?: AlertSeverity;
  label: string;
  id: string;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export interface CommandResult {
  commandId: string;
  service: string;
  entity: string;
  control: string;
  state: AckState | 'timeout' | 'blocked';
  progress: number | null;
  reason: string | null;
  detail: string | null;
  /** Human readable explanation, including safeguard rejections. */
  message: string;
  sentTs: number;
  ackTs: number | null;
}

export interface CommandRecord extends CommandResult {
  value: unknown;
  researcher: string;
  researcherName: string | null;
  note: string | null;
}

// ---------------------------------------------------------------------------
// Socket.IO event map
// ---------------------------------------------------------------------------

export interface SocketEvents {
  'platform:hello': {
    services: ServiceDescriptor[];
    snapshots: ServiceSnapshot[];
    alerts: PlatformAlert[];
    alertSummary: AlertSummary;
    ingest: IngestStats;
    replay: ReplayState;
    serverTime: number;
  };
  'service:snapshot': ServiceSnapshot;
  'service:raw': RawFeed;
  'ingest:stats': IngestStats;
  'alerts:list': { alerts: PlatformAlert[]; summary: AlertSummary };
  'alert:update': PlatformAlert;
  'replay:frame': ReplayFrame;
  'replay:state': ReplayState;
  'command:update': CommandRecord;
  'platform:notice': { level: 'info' | 'warning' | 'error'; message: string; ts: number };
}

// ---------------------------------------------------------------------------
// Client -> server socket events
// ---------------------------------------------------------------------------

export interface ClientEvents {
  /** Start/stop the high-volume topology-driven feed for one service. */
  'raw:subscribe': { service: string };
  'raw:unsubscribe': { service: string };
  /** Replay transport: the server owns the cursor, the client only steers it. */
  'replay:start': { fromTs?: number; toTs?: number } | undefined;
  'replay:play': undefined;
  'replay:pause': undefined;
  'replay:stop': undefined;
  'replay:seek': { ts: number };
  'replay:speed': { speed: number };
  'replay:direction': { direction: 1 | -1 };
}

export const SOCKET_EVENTS = [
  'platform:hello',
  'service:snapshot',
  'service:raw',
  'ingest:stats',
  'alerts:list',
  'alert:update',
  'replay:frame',
  'replay:state',
  'command:update',
  'platform:notice',
] as const;
