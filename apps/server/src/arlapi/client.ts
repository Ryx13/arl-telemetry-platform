import type { AlertLimit, Researcher, ResearcherVerification, Target } from '@arl/shared';
import type { AppConfig } from '../config/env';
import { createLogger } from '../logger';

const log = createLogger('arl-api');

/** Researcher codes are `arl-` + three characters; enforced before any URL use. */
const RESEARCHER_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{2,31}$/;
const SERVICE_PATTERN = /^[a-z]{3,8}$/;

interface CacheEntry<T> {
  value: T;
  expiresTs: number;
}

interface ApiErrorShape {
  error?: string;
  detail?: string | null;
}

export class ArlApiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArlApiUnavailableError';
  }
}

/**
 * Thin client for the ARL API. Every call is timeout-bounded and degrades to a
 * typed "unavailable" result instead of throwing into request handlers: the
 * dashboard must keep working when the API is down, and the lab's register
 * must never be assumed valid.
 */
export class ArlApiClient {
  private readonly researchers = new Map<string, CacheEntry<Researcher | null>>();
  private readonly verifications = new Map<string, CacheEntry<ResearcherVerification>>();
  private targetsCache: CacheEntry<Target[]> | null = null;
  private readonly limits = new Map<string, CacheEntry<AlertLimit[]>>();
  private lastFailureTs = 0;
  private consecutiveFailures = 0;

  constructor(private readonly config: AppConfig['api']) {}

  // --- low level ----------------------------------------------------------

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await fetch(`${this.config.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          accept: 'application/json',
          ...(init?.body ? { 'content-type': 'application/json' } : {}),
          ...(init?.headers ?? {}),
        },
      });

      if (response.status === 404) {
        const body = (await response.json().catch(() => ({}))) as ApiErrorShape;
        throw new NotFoundError(body.detail ?? path);
      }
      if (!response.ok) {
        throw new ArlApiUnavailableError(`ARL API ${path} responded ${response.status}`);
      }
      this.consecutiveFailures = 0;
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof NotFoundError) throw error;
      this.consecutiveFailures += 1;
      this.lastFailureTs = Date.now();
      const message = error instanceof Error ? error.message : String(error);
      throw new ArlApiUnavailableError(`ARL API ${path} failed: ${message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** True when the API has failed at least once in the last 30 s. */
  get degraded(): boolean {
    return this.consecutiveFailures > 0 && Date.now() - this.lastFailureTs < 30_000;
  }

  // --- researchers --------------------------------------------------------

  async getResearcher(code: string): Promise<Researcher | null> {
    const normalized = code.trim().toLowerCase();
    if (!RESEARCHER_CODE_PATTERN.test(normalized)) return null;

    const cached = this.researchers.get(normalized);
    if (cached && cached.expiresTs > Date.now()) return cached.value;

    try {
      const researcher = await this.request<Researcher>(`/v1/researchers/${encodeURIComponent(normalized)}`);
      this.researchers.set(normalized, {
        value: researcher,
        expiresTs: Date.now() + 60_000,
      });
      return researcher;
    } catch (error) {
      if (error instanceof NotFoundError) {
        this.researchers.set(normalized, { value: null, expiresTs: Date.now() + 30_000 });
        return null;
      }
      throw error;
    }
  }

  /**
   * Mirrors the check the ARL services perform themselves: the researcher must
   * exist, be active, and list the service in their experiments.
   */
  async verifyResearcher(code: string, service: string): Promise<ResearcherVerification> {
    const normalized = code.trim().toLowerCase();
    const cacheKey = `${normalized}:${service}`;
    const cached = this.verifications.get(cacheKey);
    if (cached && cached.expiresTs > Date.now()) {
      return { ...cached.value, source: 'cache' };
    }

    const checkedTs = Date.now();
    if (!RESEARCHER_CODE_PATTERN.test(normalized) || !SERVICE_PATTERN.test(service)) {
      // A code that cannot exist is rejected locally: saying "unknown" here
      // would imply the register was asked, and "api" would blame the network.
      return {
        code: normalized,
        valid: false,
        reason: 'invalid_code',
        researcher: null,
        service,
        checkedTs,
        source: 'local',
      };
    }

    try {
      const body = await this.request<{ valid: boolean; reason: string | null }>(
        '/v1/researchers/verify',
        {
          method: 'POST',
          body: JSON.stringify({ code: normalized, service }),
        },
      );
      const researcher = await this.getResearcher(normalized).catch(() => null);
      const verification: ResearcherVerification = {
        code: normalized,
        valid: body.valid,
        reason: body.reason,
        researcher,
        service,
        checkedTs,
        source: 'api',
      };
      this.verifications.set(cacheKey, {
        value: verification,
        expiresTs: checkedTs + 60_000,
      });
      return verification;
    } catch (error) {
      // Local fallback: if the API is unreachable we do NOT guess. Commands
      // are refused; the UI shows the register as unavailable.
      log.warn('researcher verification unavailable', {
        reason: error instanceof Error ? error.message : String(error),
      });
      return {
        code: normalized,
        valid: false,
        reason: 'api_unavailable',
        researcher: null,
        service,
        checkedTs,
        source: 'unavailable',
      };
    }
  }

  // --- catalogue & limits -------------------------------------------------

  async getTargets(): Promise<Target[]> {
    if (this.targetsCache && this.targetsCache.expiresTs > Date.now()) {
      return this.targetsCache.value;
    }
    try {
      const targets = await this.request<Target[]>('/v1/targets');
      const safe = targets.filter(
        (target) =>
          typeof target.id === 'string' &&
          Number.isFinite(target.ra_rad) &&
          Number.isFinite(target.dec_rad) &&
          Number.isFinite(target.fov_rad),
      );
      this.targetsCache = { value: safe, expiresTs: Date.now() + 300_000 };
      return safe;
    } catch {
      return this.targetsCache?.value ?? [];
    }
  }

  async getAlertLimits(service: string): Promise<AlertLimit[]> {
    const cached = this.limits.get(service);
    if (cached && cached.expiresTs > Date.now()) return cached.value;
    if (!SERVICE_PATTERN.test(service)) return [];
    try {
      const limits = await this.request<AlertLimit[]>(
        `/v1/alert-limits/${encodeURIComponent(service)}`,
      );
      const safe = limits.filter(
        (limit) => typeof limit.key === 'string' && Number.isFinite(limit.value),
      );
      this.limits.set(service, { value: safe, expiresTs: Date.now() + 300_000 });
      return safe;
    } catch {
      return cached?.value ?? [];
    }
  }

  async health(): Promise<{ status: string; database: boolean; broker: boolean | null } | null> {
    try {
      return await this.request<{ status: string; database: boolean; broker: boolean | null }>(
        '/healthz',
      );
    } catch {
      return null;
    }
  }
}

class NotFoundError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'NotFoundError';
  }
}
