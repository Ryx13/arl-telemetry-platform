import { useEffect, useState } from 'react';
import type { CommandRecord, ResearcherVerification } from '@arl/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { api } from '@/lib/api';
import { formatAge } from '@/lib/format';
import { consoleStore, useConsole } from '@/lib/store';
import { cn } from '@/lib/utils';

const STORAGE_KEY = 'arl.researcher.code';

/** Rejection reasons, phrased the way an operator reads them. */
const REJECTIONS: Record<string, string> = {
  invalid_code: 'that is not a researcher code: lower-case letters, digits and hyphens',
  unknown: 'no researcher is registered with that code',
  defunct: 'that researcher is defunct',
  researcher_not_permitted: 'that researcher is not cleared for this service',
  researcher_defunct: 'that researcher is defunct',
  api_unavailable: 'the researcher register is unreachable',
};

/** Command state -> the tone the console already uses for alert severity. */
export function toneFor(state: CommandRecord['state']): 'good' | 'warn' | 'bad' | 'neutral' | 'info' {
  switch (state) {
    case 'completed':
    case 'accepted':
      return 'good';
    case 'in_progress':
      return 'info';
    case 'blocked':
      return 'warn';
    case 'rejected':
    case 'failed':
    case 'timeout':
      return 'bad';
    default:
      return 'neutral';
  }
}

export function CommandLine({ record }: { record: CommandRecord }) {
  return (
    <li className="flex items-baseline gap-2 px-3 py-1.5 text-[11px]">
      <span className="w-9 shrink-0 font-mono text-[10px] text-muted-foreground/70">{formatAge(record.sentTs)}</span>
      <Badge tone={toneFor(record.state)}>{record.state}</Badge>
      <span className="font-mono text-foreground/80">{record.control}</span>
      <span className="truncate font-mono text-muted-foreground/80">{record.entity}</span>
      <span className="ml-auto truncate text-right text-muted-foreground" title={record.message}>
        {record.message}
      </span>
    </li>
  );
}

/**
 * One control this console can send.
 *
 * The platform's command pipeline already validates the value against the
 * topology and the module's safeguards; the shape here only decides the widget
 * and the value it starts from.
 */
export interface ControlAction {
  /** Control key, e.g. `sample_interval`. */
  control: string;
  label: string;
  entity: string;
  kind: 'button' | 'toggle' | 'select' | 'number';
  /** Current value, for toggles and the starting point of number/select widgets. */
  current?: unknown;
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  hint?: string;
  disabled?: boolean;
}

interface ControlConsoleProps {
  service: string;
  actions: ControlAction[];
  /** Why some actions are unavailable right now, shown above them. */
  notice?: string | null;
}

/**
 * Researcher gate, action list and audit trail.
 *
 * Every action goes through the platform's command pipeline, which verifies the
 * researcher, checks the service's own topology, applies the module's safeguards
 * and waits for the acknowledgement -- so the panel never has to guess whether a
 * command worked.
 */
export function ControlConsole({ service, actions, notice }: ControlConsoleProps) {
  const { commands, lastCommand, replay } = useConsole();
  const [code, setCode] = useState(() => localStorage.getItem(STORAGE_KEY) ?? '');
  const [verification, setVerification] = useState<ResearcherVerification | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const verify = async (candidate: string) => {
    const trimmed = candidate.trim();
    if (trimmed.length === 0) return;
    setChecking(true);
    setError(null);
    try {
      const result = await api.post<ResearcherVerification>('/api/researchers/verify', { code: trimmed, service });
      setVerification(result);
      if (result.valid) {
        localStorage.setItem(STORAGE_KEY, trimmed);
      } else {
        localStorage.removeItem(STORAGE_KEY);
        setError(REJECTIONS[result.reason ?? 'unknown'] ?? `rejected: ${result.reason ?? 'unknown'}`);
      }
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void consoleStore.loadCommands(service);
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) void verify(stored);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service]);

  const authorised = verification?.valid === true;
  // Replay is a read-only view of the past: the platform refuses commands while
  // the cursor is active, so the console says so instead of letting an operator
  // discover it after clicking.
  const replaying = replay?.active === true;

  const send = async (action: ControlAction, value: unknown) => {
    if (!authorised) {
      setError('Verify a researcher code first.');
      return;
    }
    setBusy(action.control);
    setError(null);
    try {
      await api.post(`/api/services/${service}/commands`, {
        entity: action.entity,
        control: action.control,
        value,
        researcher: code.trim(),
      });
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const draft = (action: ControlAction): string =>
    drafts[action.control] ?? (action.current === undefined || action.current === null ? '' : String(action.current));

  return (
    <Card id="control-console">
      <CardHeader>
        <CardTitle>Controls</CardTitle>
        <Badge tone={authorised ? 'good' : 'warn'}>
          {authorised ? verification?.researcher?.name ?? verification?.researcher?.code ?? 'verified' : 'researcher'}
        </Badge>
      </CardHeader>
      <CardContent className="space-y-3">
        <form
          className="flex gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            void verify(code);
          }}
        >
          <input
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder="researcher code"
            spellCheck={false}
            autoComplete="off"
            className={cn(
              'h-8 min-w-0 flex-1 rounded-sm border bg-black/50 px-2 font-mono text-[12px] outline-none',
              authorised ? 'border-emerald-400/40' : 'border-border focus:border-primary/60',
            )}
          />
          <Button type="submit" size="sm" variant="secondary" disabled={checking || code.trim().length === 0}>
            {checking ? '…' : 'verify'}
          </Button>
        </form>

        {!authorised ? (
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Controls are locked until a researcher code from the register is verified. Every command is recorded with
            that code and the service&apos;s acknowledgement.
          </p>
        ) : null}

        {notice ? <p className="font-mono text-[11px] text-amber-300/90">{notice}</p> : null}
        {replaying ? (
          <p className="font-mono text-[11px] text-violet-300/90">
            replay is running: controls are locked until you return to live data.
          </p>
        ) : null}
        {error ? <p className="font-mono text-[11px] text-red-300/90">{error}</p> : null}

        {/* The last acknowledgement, for the service this console belongs to:
            a command that is blocked or times out has to say so where the button is. */}
        {lastCommand && lastCommand.service === service ? (
          <div
            className={cn(
              'rounded-sm border px-2.5 py-2',
              toneFor(lastCommand.state) === 'bad'
                ? 'border-red-500/40 bg-red-500/10'
                : toneFor(lastCommand.state) === 'warn'
                  ? 'border-amber-500/40 bg-amber-500/10'
                  : toneFor(lastCommand.state) === 'good'
                    ? 'border-emerald-500/40 bg-emerald-500/10'
                    : 'border-border/80 bg-black/40',
            )}
          >
            <div className="flex items-center gap-2">
              <Badge tone={toneFor(lastCommand.state)}>{lastCommand.state}</Badge>
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground/85">
                {lastCommand.control} · {lastCommand.entity}
              </span>
              {lastCommand.progress !== null && lastCommand.progress < 1 ? (
                <span className="font-mono text-[10px] tabular-nums text-violet-300">
                  {Math.round(lastCommand.progress * 100)}%
                </span>
              ) : null}
              <button
                type="button"
                onClick={() => consoleStore.clearCommand()}
                className="font-mono text-[10px] text-muted-foreground hover:text-foreground"
                title="Dismiss"
              >
                ✕
              </button>
            </div>
            <p className="mt-1 text-[11px] leading-snug text-muted-foreground">{lastCommand.message}</p>
          </div>
        ) : null}

        <div className="grid grid-cols-2 gap-2">
          {actions.map((action) => {
            const disabled = !authorised || replaying || action.disabled === true || busy === action.control;
            if (action.kind === 'number' || action.kind === 'select') {
              return (
                <form
                  key={`${action.entity}:${action.control}`}
                  className="col-span-2 flex items-end gap-1.5"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const raw = new FormData(event.currentTarget).get(action.control);
                    const value = action.kind === 'number' ? Number(raw) : String(raw);
                    if (action.kind === 'number' && !Number.isFinite(value as number)) {
                      setError('Enter a number first.');
                      return;
                    }
                    void send(action, value);
                  }}
                >
                  <label className="min-w-0 flex-1">
                    <span className="label-tech">{action.label}</span>
                    {action.kind === 'select' ? (
                      <select
                        name={action.control}
                        value={draft(action)}
                        onChange={(event) => setDrafts((current) => ({ ...current, [action.control]: event.target.value }))}
                        disabled={disabled}
                        className="mt-0.5 h-7 w-full rounded-sm border border-border bg-black/50 px-1 font-mono text-[11px]"
                      >
                        {(action.options ?? []).map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        name={action.control}
                        type="number"
                        value={draft(action)}
                        min={action.min}
                        max={action.max}
                        step={action.step ?? 1}
                        onChange={(event) => setDrafts((current) => ({ ...current, [action.control]: event.target.value }))}
                        disabled={disabled}
                        className="mt-0.5 h-7 w-full rounded-sm border border-border bg-black/50 px-1 font-mono text-[11px]"
                      />
                    )}
                  </label>
                  <Button type="submit" size="sm" variant="secondary" disabled={disabled}>
                    set
                  </Button>
                  {action.unit ? <span className="pb-1 font-mono text-[10px] text-muted-foreground">{action.unit}</span> : null}
                </form>
              );
            }

            const on = action.current === true;
            return (
              <Button
                key={`${action.entity}:${action.control}`}
                size="sm"
                variant={action.kind === 'toggle' && on ? 'secondary' : 'outline'}
                disabled={disabled}
                title={action.hint}
                onClick={() => void send(action, action.kind === 'toggle' ? !on : true)}
                className="justify-start overflow-hidden text-[11px]"
              >
                <span className="truncate">{action.kind === 'toggle' ? `${on ? 'disable' : 'enable'} ${action.label}` : action.label}</span>
              </Button>
            );
          })}
        </div>

        <div className="-mx-3 -mb-3 rounded-b-sm border-t border-border/60">
          <ul className="max-h-40 divide-y divide-border/40 overflow-auto">
            {commands.length === 0 ? (
              <li className="px-3 py-4 text-center text-[11px] text-muted-foreground">No commands sent yet.</li>
            ) : (
              commands.slice(0, 8).map((record) => <CommandLine key={record.commandId} record={record} />)
            )}
          </ul>
        </div>
      </CardContent>
    </Card>
  );
}
