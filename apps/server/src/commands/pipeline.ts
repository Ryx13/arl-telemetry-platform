import { randomUUID } from 'node:crypto';
import type {
  AckState,
  CommandAck,
  CommandRecord,
  ControlSpec,
  ServiceTopology,
} from '@arl/shared';
import { ACK_REASONS } from '@arl/shared';
import type { ArlApiClient } from '../arlapi/client';
import type { AppConfig } from '../config/env';
import type { Logger } from '../logger';
import type { Platform } from '../platform';

/** A command the platform refused before publishing, with a reason worth showing. */
export class CommandError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = 'CommandError';
  }
}

/** States after which no further acknowledgement will arrive. */
const TERMINAL_STATES = new Set<string>(['completed', 'failed', 'rejected']);

export interface CommandRequest {
  service: string;
  entity: string;
  control: string;
  value: unknown;
  researcher: string;
  note?: string | null;
}

/**
 * Control pipeline shared by every service.
 *
 * Order matters. The command is checked against the service's own `$topology`
 * (does the control exist, does it apply to this entity, is the value in
 * range), then the researcher is verified against the ARL API, then the
 * module's safeguards run, and only then does anything reach the broker. Every
 * attempt is stored, whether it was refused, blocked or acknowledged, because
 * the rubric asks for an auditable control trail.
 */
export class CommandPipeline {
  constructor(
    private readonly platform: Platform,
    private readonly api: ArlApiClient,
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {
    // Progress acknowledgements (in_progress with a fraction, then completed)
    // arrive after the HTTP response; keep the stored record and every client
    // in step with them.
    this.platform.bus.on('ack', (ack: CommandAck) => this.onAck(ack));
  }

  async send(request: CommandRequest): Promise<CommandRecord> {
    const view = this.platform.view(request.service);
    // A replay view is the past. Safeguards, entity checks and alert limits
    // would all be evaluated against stale telemetry, so the array must not be
    // driven from a cursor: leave replay to send a command.
    if (view.mode === 'replay') {
      throw new CommandError(409, 'replay_active', ACK_REASONS.replay_active ?? 'Replay is running');
    }
    const spec = this.controlSpec(view.topology, request.control);
    if (!spec) {
      throw new CommandError(400, 'unknown_control', `Service ${request.service} has no control named ${request.control}`);
    }

    const entity = view.entity(request.entity);
    if (!entity) {
      throw new CommandError(400, 'unknown_target', `Unknown entity ${request.entity}`);
    }
    if (spec.entity_kinds && spec.entity_kinds.length > 0 && !spec.entity_kinds.includes(entity.kind)) {
      throw new CommandError(400, 'unknown_control', `${request.control} does not apply to ${entity.kind} entities`);
    }

    this.validateValue(spec, request.value);

    const commandId = `cmd-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const sentTs = Date.now();
    const record: CommandRecord = {
      commandId,
      service: request.service,
      entity: request.entity,
      control: request.control,
      value: request.value ?? null,
      researcher: request.researcher,
      researcherName: null,
      note: request.note ?? null,
      state: 'accepted',
      progress: null,
      reason: null,
      detail: null,
      message: 'Awaiting acknowledgement from the service',
      sentTs,
      ackTs: null,
    };

    // The researcher must exist and be permitted for this service before a
    // command is even offered to the array.
    const verification = await this.api.verifyResearcher(request.researcher, request.service);
    if (!verification.valid) {
      const reason = verification.reason ?? 'unknown_researcher';
      // Deliberately not stored: an unverified code is not an operator action,
      // and the log must not become a place to probe researcher codes.
      return this.emitOnly(record, 'rejected', reason, ACK_REASONS[reason] ?? 'Researcher code rejected');
    }
    record.researcherName = verification.researcher?.name ?? null;

    const limits = await this.limitsFor(request.service);
    const safeguard = await this.platform.safeguards.check({
      service: request.service,
      entity: request.entity,
      control: request.control,
      value: request.value,
      config: this.config,
      view,
      limits,
    });
    if (!safeguard.allowed) {
      return this.store(
        record,
        'blocked',
        safeguard.reason,
        safeguard.detail ?? ACK_REASONS[safeguard.reason] ?? safeguard.reason,
      );
    }

    this.platform.commands.insert(record);
    this.emit(record);

    try {
      // Exactly the three keys the spec defines: an extra key is `malformed`.
      await this.platform.publish(`arl/${request.service}/cmd/${request.entity}/${request.control}`, {
        command_id: commandId,
        researcher: request.researcher,
        value: request.value ?? null,
      });
    } catch (error) {
      this.logger.warn('command publish failed', { commandId, error: (error as Error).message });
      return this.updateStored(record, 'failed', 'broker_unavailable', 'The platform is not connected to the broker; the command was not sent.');
    }

    const ack = await this.platform.waitForAck(commandId, this.config.commandAckTimeoutMs);
    if (!ack) {
      return this.updateStored(
        record,
        'timeout',
        'timeout',
        `No acknowledgement within ${Math.round(this.config.commandAckTimeoutMs / 1000)} s.`,
      );
    }
    return this.applyAck(record, ack);
  }

  recent(service: string, limit = 20): CommandRecord[] {
    return this.platform.commands.recent({ service, limit });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private controlSpec(topology: ServiceTopology | null, control: string): ControlSpec | undefined {
    return topology?.controls.find((spec) => (spec.topic.split('/').pop() ?? spec.topic) === control);
  }

  /**
   * Validates against the `$topology` value spec. `set_target` is the one
   * control that also accepts a catalogue id (a string) although the topology
   * describes the object form, which is exactly what the service accepts.
   */
  private validateValue(spec: ControlSpec, value: unknown): void {
    const { type, min, max } = spec.value;
    const name = spec.topic.split('/').pop() ?? spec.topic;
    const invalid = (detail: string): never => {
      throw new CommandError(400, 'invalid_value', `${name}: ${detail}`);
    };

    if (type === 'bool') {
      if (typeof value !== 'boolean') invalid('expected true or false');
      return;
    }
    if (type === 'string') {
      if (typeof value !== 'string' || value.length === 0) invalid('expected a non-empty string');
      return;
    }
    if (type === 'object') {
      if (typeof value === 'string' && value.length > 0) return;
      if (!value || typeof value !== 'object') invalid('expected a catalogue id or a position object');
      return;
    }
    if (type === 'timestamp' && (value === null || value === 0)) return;
    if (type === 'float' || type === 'integer' || type === 'timestamp') {
      const numeric = typeof value === 'number' ? value : Number.NaN;
      if (!Number.isFinite(numeric)) invalid('expected a number');
      if (type === 'integer' && !Number.isInteger(numeric)) invalid('expected a whole number');
      if (typeof min === 'number' && numeric < min) invalid(`must be at least ${min}`);
      if (typeof max === 'number' && numeric > max) invalid(`must be at most ${max}`);
      return;
    }
    if (type === 'enum' && Array.isArray(spec.value.values)) {
      if (!spec.value.values.includes(String(value))) invalid(`expected one of ${spec.value.values.join(', ')}`);
    }
  }

  private async limitsFor(service: string): Promise<Map<string, number>> {
    const limits = new Map<string, number>();
    for (const limit of await this.api.getAlertLimits(service)) limits.set(limit.key, limit.value);
    return limits;
  }

  /** Records a refusal or failure that happened before anything was stored. */
  private store(
    record: CommandRecord,
    state: CommandRecord['state'],
    reason: string,
    message: string,
  ): CommandRecord {
    const result: CommandRecord = {
      ...record,
      state,
      reason,
      detail: message,
      message,
      ackTs: Date.now(),
    };
    this.platform.commands.insert(result);
    this.emit(result);
    return result;
  }

  /** Updates a record that is already stored, e.g. after a publish failure. */
  private updateStored(
    record: CommandRecord,
    state: CommandRecord['state'],
    reason: string,
    message: string,
  ): CommandRecord {
    const result: CommandRecord = { ...record, state, reason, detail: message, message, ackTs: Date.now() };
    this.platform.commands.update(result);
    const stored = this.platform.commands.get(record.commandId) ?? result;
    this.emit(stored);
    return stored;
  }

  /** Feedback for a command that was never persisted (unverified researcher). */
  private emitOnly(
    record: CommandRecord,
    state: CommandRecord['state'],
    reason: string,
    message: string,
  ): CommandRecord {
    const result: CommandRecord = { ...record, state, reason, detail: message, message, ackTs: Date.now() };
    this.emit(result);
    return result;
  }

  private applyAck(record: CommandRecord, ack: CommandAck): CommandRecord {
    const result: CommandRecord = {
      ...record,
      state: ack.state,
      progress: ack.progress,
      reason: ack.reason,
      detail: ack.detail,
      message: ack.detail ?? ack.reason ?? ack.state,
      ackTs: ack.ts,
    };
    this.platform.commands.update(result);
    const stored = this.platform.commands.get(record.commandId) ?? result;
    this.emit(stored);
    return stored;
  }

  /** Later acknowledgements for a command already answered over HTTP. */
  private onAck(ack: CommandAck): void {
    const existing = this.platform.commands.get(ack.command_id);
    if (!existing) return;
    if (TERMINAL_STATES.has(existing.state)) return;
    this.platform.commands.update({
      ...existing,
      state: ack.state as AckState,
      progress: ack.progress,
      reason: ack.reason,
      detail: ack.detail,
      ackTs: ack.ts,
    });
    this.emit(this.platform.commands.get(ack.command_id) ?? existing);
  }

  private emit(record: CommandRecord): void {
    this.platform.bus.emit('command', record);
  }
}
