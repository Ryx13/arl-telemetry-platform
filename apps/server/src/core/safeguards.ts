import type { Safeguard, SafeguardContext, SafeguardRegistry, SafeguardResult } from './types';

const ALLOWED: SafeguardResult = { allowed: true, reason: 'ok' };

/**
 * Per-control preconditions. The shell runs these before a command leaves the
 * platform, so an operator gets an immediate explanation instead of waiting for
 * the service to reject the command (or, worse, for the hardware to accept it).
 *
 * A module registers safeguards under the control name it appears in
 * `$topology`; `*` runs for every control of that service.
 */
export class SafeguardRegistryImpl implements SafeguardRegistry {
  private readonly byControl = new Map<string, Safeguard[]>();

  add(control: string, safeguard: Safeguard): void {
    const existing = this.byControl.get(control);
    if (existing) existing.push(safeguard);
    else this.byControl.set(control, [safeguard]);
  }

  controls(): string[] {
    return [...this.byControl.keys()];
  }

  async check(context: SafeguardContext): Promise<SafeguardResult> {
    const chain = [...(this.byControl.get('*') ?? []), ...(this.byControl.get(context.control) ?? [])];
    for (const safeguard of chain) {
      // A thrown safeguard is a platform fault, not a licence to publish.
      const result = await safeguard(context);
      if (!result.allowed) return result;
    }
    return ALLOWED;
  }
}

/** Convenience: build a safeguard that only trips when a numeric value is outside bounds. */
export function numericRange(min: number | undefined, max: number | undefined, label: string): Safeguard {
  return (context) => {
    const value = Number(context.value);
    if (!Number.isFinite(value)) return { allowed: false, reason: 'invalid_value', detail: `${label} must be a number` };
    if (min !== undefined && value < min) {
      return { allowed: false, reason: 'invalid_value', detail: `${label} must be at least ${min}` };
    }
    if (max !== undefined && value > max) {
      return { allowed: false, reason: 'invalid_value', detail: `${label} must be at most ${max}` };
    }
    return ALLOWED;
  };
}
