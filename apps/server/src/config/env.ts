import path from 'node:path';
import { z } from 'zod';

/**
 * A flag written in an env file.
 *
 * `z.coerce.boolean()` is `Boolean(value)`, so the string `"false"` — which is
 * what a `.env` file contains — would switch the feature on. Only the words
 * below count; anything else is an error the operator can see.
 */
const flag = (fallback: boolean) =>
  z
    .preprocess((value) => {
      if (typeof value === 'boolean') return value;
      if (typeof value !== 'string') return value;
      const normalised = value.trim().toLowerCase();
      if (['1', 'true', 'yes', 'on'].includes(normalised)) return true;
      if (['', '0', 'false', 'no', 'off'].includes(normalised)) return false;
      return value;
    }, z.boolean())
    .default(fallback);

/**
 * Configuration is read from the environment exactly as the exam brief
 * requires (`ARL_API_ADDRESS`, `MQTT_BROKER_ADDRESS`, ...). Nothing here has a
 * credential baked in: the broker user/password are optional and empty by
 * default, and are never logged.
 */
const EnvSchema = z.object({
  MQTT_BROKER_ADDRESS: z.string().min(1).default('localhost'),
  MQTT_BROKER_PORT: z.coerce.number().int().min(1).max(65535).default(1883),
  // The exam handout's broker block spells the user `MQTT_BROKER_USERNAME` while
  // the simulator binaries read `MQTT_BROKER_USER`; accept both so neither form
  // silently leaves the platform connecting as an anonymous stranger.
  MQTT_BROKER_USER: z.string().optional(),
  MQTT_BROKER_USERNAME: z.string().optional(),
  MQTT_BROKER_PASSWORD: z.string().optional().default(''),
  MQTT_TLS: flag(false),
  MQTT_TLS_CA_FILE: z.string().optional().default(''),
  MQTT_TLS_CERT_FILE: z.string().optional().default(''),
  MQTT_TLS_KEY_FILE: z.string().optional().default(''),

  ARL_API_ADDRESS: z.string().min(1).default('localhost'),
  ARL_API_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  ARL_API_TIMEOUT_MS: z.coerce.number().int().min(250).max(60_000).default(4000),

  HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HTTP_HOST: z.string().default('0.0.0.0'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  DATABASE_PATH: z.string().default('./data/arl.sqlite'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  INGEST_QUEUE_CAPACITY: z.coerce.number().int().min(100).max(1_000_000).default(25_000),
  INGEST_BATCH_SIZE: z.coerce.number().int().min(1).max(10_000).default(500),
  INGEST_FLUSH_INTERVAL_MS: z.coerce.number().int().min(20).max(5000).default(250),
  RETENTION_HOURS: z.coerce.number().min(1).max(24 * 365).default(72),

  /** Researcher code check cache, mirroring the services' own TTL. */
  RESEARCHER_CACHE_TTL_MS: z.coerce.number().int().min(0).max(600_000).default(60_000),
  /** How long to wait for a terminal command acknowledgement. */
  COMMAND_ACK_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(20_000),
});

export type Env = z.infer<typeof EnvSchema>;

export interface AppConfig {
  mqtt: {
    url: string;
    host: string;
    port: number;
    username?: string;
    password?: string;
    tls: boolean;
    caFile?: string;
    certFile?: string;
    keyFile?: string;
    clientId: string;
  };
  api: { baseUrl: string; timeoutMs: number };
  http: { port: number; host: string; corsOrigins: string[] };
  db: { file: string };
  logLevel: Env['LOG_LEVEL'];
  ingest: {
    queueCapacity: number;
    batchSize: number;
    flushIntervalMs: number;
    retentionHours: number;
  };
  researcherCacheTtlMs: number;
  commandAckTimeoutMs: number;
}

/** Redacts credentials so config can be logged safely. */
export function describeConfig(config: AppConfig): Record<string, unknown> {
  return {
    mqtt: {
      url: config.mqtt.url,
      tls: config.mqtt.tls,
      authenticated: Boolean(config.mqtt.username),
    },
    api: { baseUrl: config.api.baseUrl },
    http: { host: config.http.host, port: config.http.port },
    db: { file: config.db.file },
    ingest: config.ingest,
    logLevel: config.logLevel,
  };
}

/**
 * Accept an address however it is written in the environment: a bare host, a
 * `host:port`, or a full URL with a scheme. The exam handout gives the real
 * endpoints as URLs while local development uses plain hosts, and both have to
 * land on the same normalised form.
 */
function resolveAddress(raw: string, defaultPort: number, defaultScheme: string): { url: string; host: string; port: number } {
  const trimmed = raw.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `${defaultScheme}://${trimmed}`;
  const parsed = new URL(withScheme);
  const port = parsed.port.length > 0 ? Number(parsed.port) : defaultPort;
  return { url: `${parsed.protocol}//${parsed.hostname}:${port}`, host: parsed.hostname, port };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  const value = parsed.data;

  const scheme = value.MQTT_TLS ? 'mqtts' : 'mqtt';
  const username = (value.MQTT_BROKER_USER ?? value.MQTT_BROKER_USERNAME ?? '').trim();
  const password = username.length > 0 ? value.MQTT_BROKER_PASSWORD : '';
  const broker = resolveAddress(value.MQTT_BROKER_ADDRESS, value.MQTT_BROKER_PORT, scheme);
  const api = resolveAddress(value.ARL_API_ADDRESS, value.ARL_API_PORT, 'http');

  return {
    mqtt: {
      url: broker.url,
      host: broker.host,
      port: broker.port,
      username: username.length > 0 ? username : undefined,
      password: password.length > 0 ? password : undefined,
      tls: value.MQTT_TLS,
      caFile: value.MQTT_TLS_CA_FILE || undefined,
      certFile: value.MQTT_TLS_CERT_FILE || undefined,
      keyFile: value.MQTT_TLS_KEY_FILE || undefined,
      clientId: `arl-platform-${process.pid}-${Math.random().toString(16).slice(2, 8)}`,
    },
    api: {
      baseUrl: api.url,
      timeoutMs: value.ARL_API_TIMEOUT_MS,
    },
    http: {
      port: value.HTTP_PORT,
      host: value.HTTP_HOST,
      corsOrigins: value.CORS_ORIGIN.split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    },
    db: { file: path.resolve(value.DATABASE_PATH) },
    logLevel: value.LOG_LEVEL,
    ingest: {
      queueCapacity: value.INGEST_QUEUE_CAPACITY,
      batchSize: value.INGEST_BATCH_SIZE,
      flushIntervalMs: value.INGEST_FLUSH_INTERVAL_MS,
      retentionHours: value.RETENTION_HOURS,
    },
    researcherCacheTtlMs: value.RESEARCHER_CACHE_TTL_MS,
    commandAckTimeoutMs: value.COMMAND_ACK_TIMEOUT_MS,
  };
}
