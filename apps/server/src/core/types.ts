import type { Router } from 'express';
import type {
  EntitySpec,
  Sample,
  ServiceDescriptor,
  ServiceEvent,
  ServiceSnapshot,
  ServiceTopology,
  StateChange,
  Target,
  ViewMode,
} from '@arl/shared';
import type { AppConfig } from '../config/env';
import type { Logger } from '../logger';
import type { ArlApiClient } from '../arlapi/client';

/**
 * Read-only projection of a service's data at one instant.
 *
 * The same `DataView` interface is implemented twice -- once over the live
 * in-memory index, once over SQLite at a replay cursor -- so every service
 * module derives its view model from identical code in both modes. That is
 * what makes replay a platform feature rather than a per-service feature.
 */
export interface DataView {
  readonly mode: ViewMode;
  readonly service: string;
  readonly nowTs: number;
  readonly topology: ServiceTopology | null;

  /** Newest sample for one entity's stream. */
  sample(stream: string, entity: string): Sample | undefined;
  /** Newest sample per entity for a stream (all entities that reported). */
  samples(stream: string): Sample[];
  state<T = unknown>(entity: string, item: string): T | undefined;
  states(item: string): { entity: string; ts: number; value: unknown }[];
  entities(kind?: string): EntitySpec[];
  entity(id: string): EntitySpec | undefined;
  events(kinds: string[], limit: number): ServiceEvent[];
  /**
   * Every sample of one stream inside the current window. Only a view that
   * holds history can answer (replay), so live modules accumulate what they
   * need incrementally instead of replaying it from a ring.
   */
  history?(stream: string): Sample[];
  /** Seconds between `nowTs` and the newest sample for the service. */
  stalenessS: number | null;
  activeAlertCount(): number;
}

export interface SafeguardContext {
  service: string;
  entity: string;
  control: string;
  value: unknown;
  config: AppConfig;
  view: DataView;
  /** Alert limits fetched from the ARL API, when available. */
  limits: Map<string, number>;
}

export interface SafeguardResult {
  allowed: boolean;
  /** Machine readable reason, shown verbatim in the UI. */
  reason: string;
  /** Operator-facing explanation of what to do instead. */
  detail?: string;
}

export type Safeguard = (context: SafeguardContext) => SafeguardResult | Promise<SafeguardResult>;

export interface SafeguardRegistry {
  /** Registers a precondition checked before a control command is published. */
  add(control: string, safeguard: Safeguard): void;
  check(context: SafeguardContext): Promise<SafeguardResult>;
}

export interface ServiceRouteDeps {
  config: AppConfig;
  api: ArlApiClient;
  logger: Logger;
  /** Live view for the service. */
  view(): DataView;
  /** Read-only access for detail endpoints (e.g. stored scan images). */
  targets(): Promise<Target[]>;
  alertLimits(): Promise<Map<string, number>>;
}

/**
 * A service plug-in. Everything the platform does for a service -- ingestion,
 * persistence, alerts, replay, control validation and transport -- is provided
 * by the shell; a module contributes its derived view model, its safeguards and
 * any service-only detail endpoints.
 */
export interface ServiceModule {
  readonly descriptor: ServiceDescriptor;
  /**
   * Streams the module needs as history in replay (e.g. every scan pixel),
   * not just the newest value per entity. The shell loads the window for it.
   */
  readonly historyStreams?: string[];
  onTopology?(topology: ServiceTopology): void;
  onSamples?(samples: Sample[]): void;
  onState?(changes: StateChange[]): void;
  onEvent?(event: ServiceEvent): void;
  registerSafeguards?(registry: SafeguardRegistry): void;
  snapshot(view: DataView): ServiceSnapshot;
  routes?(deps: ServiceRouteDeps): Router;
  /** Called when the platform's data is cleared (e.g. tests). */
  reset?(): void;
}
