import { useEffect, useState } from 'react';
import type {
  CommandRecord,
  ResearcherVerification,
  RtaDishView,
  RtaSubarrayView,
  Target,
} from '@arl/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { api } from '@/lib/api';
import { formatAge } from '@/lib/format';
import { useConsole } from '@/lib/store';
import { cn } from '@/lib/utils';

const STORAGE_KEY = 'arl.researcher.code';

/** Rejection reasons, phrased the way an operator reads them. */
const REJECTIONS: Record<string, string> = {
  invalid_code: 'that is not a researcher code: lower-case letters, digits and hyphens',
  unknown: 'no researcher is registered with that code',
  defunct: 'that researcher is defunct',
  researcher_not_permitted: 'that researcher is not cleared for RTA',
  researcher_defunct: 'that researcher is defunct',
  api_unavailable: 'the researcher register is unreachable',
};

/** Command state -> the tone the console already uses for alert severity. */
function toneFor(state: CommandRecord['state']): 'good' | 'warn' | 'bad' | 'neutral' | 'info' {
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

function CommandLine({ record }: { record: CommandRecord }) {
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

interface RtaControlsProps {
  subarray: RtaSubarrayView | undefined;
  dish: RtaDishView | null;
  targets: Target[];
  subarrayIds: string[];
}

/**
 * The control surface.
 *
 * Every action goes through the platform's command pipeline, which verifies the
 * researcher, checks the service's own topology, applies the module's
 * safeguards and then waits for the acknowledgement -- so the panel never has to
 * guess whether a command worked.
 */
export function RtaControls({ subarray, dish, targets, subarrayIds }: RtaControlsProps) {
  const { commands, lastCommand } = useConsole();
  const [code, setCode] = useState(() => localStorage.getItem(STORAGE_KEY) ?? '');
  const [verification, setVerification] = useState<ResearcherVerification | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The target picker starts on its placeholder, so the send must wait for a
  // real choice: a form that looks ready but silently does nothing when the
  // placeholder is still selected reads as a broken control.
  const [targetChoice, setTargetChoice] = useState('');

  const verify = async (candidate: string) => {
    if (candidate.trim().length === 0) return;
    setChecking(true);
    setError(null);
    try {
      const result = await api.post<ResearcherVerification>('/api/researchers/verify', {
        code: candidate.trim(),
        service: 'rta',
      });
      setVerification(result);
      if (result.valid) {
        localStorage.setItem(STORAGE_KEY, candidate.trim());
      } else {
        localStorage.removeItem(STORAGE_KEY);
      }
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setChecking(false);
    }
  };

  // A remembered code is re-verified on mount: the register may have changed
  // since the last session, and a stale identity must not stay trusted.
  useEffect(() => {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) void verify(stored);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const authorised = verification?.valid === true;
  const running = subarray?.scanState === 'running';
  // "Not while scanning" controls (target, frequency, schedule) follow the
  // spec: a scan that is running or paused blocks them, a merely scheduled one
  // does not. Cancel additionally reaches a scan that has not started yet.
  const scanning = running || subarray?.scanState === 'paused';
  const cancellable = scanning || subarray?.scanState === 'scheduled';

  const send = async (entity: string, control: string, value: unknown) => {
    if (!authorised) {
      setError('Verify a researcher code first.');
      return;
    }
    setBusy(control);
    setError(null);
    try {
      await api.post('/api/services/rta/commands', {
        entity,
        control,
        value,
        researcher: code.trim(),
      });
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const readNumber = (form: HTMLFormElement, field: string): number | null => {
    const value = Number(new FormData(form).get(field));
    return Number.isFinite(value) ? value : null;
  };

  const button = (control: string, label: string, onClick: () => void, disabled = false) => (
    <Button
      key={control}
      size="sm"
      variant={control === 'cancel_scan' ? 'destructive' : 'outline'}
      disabled={!authorised || busy !== null || disabled}
      onClick={onClick}
    >
      {busy === control ? 'sending…' : label}
    </Button>
  );

  return (
    <Card id="control-console" className="corner-ticks">
      <CardHeader>
        <CardTitle>Control</CardTitle>
        <Badge tone={authorised ? 'good' : 'warn'}>
          {authorised ? verification?.researcher?.name ?? 'verified' : 'locked'}
        </Badge>
      </CardHeader>

      <CardContent className="space-y-3">
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void verify(code);
          }}
        >
          <input
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
              if (verification) setVerification(null);
            }}
            placeholder="researcher code"
            spellCheck={false}
            className="h-8 w-full rounded-sm border border-input bg-black/40 px-2 font-mono text-xs text-foreground placeholder:text-muted-foreground/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          <Button type="submit" size="sm" variant="secondary" disabled={checking || code.trim().length === 0}>
            {checking ? '…' : 'verify'}
          </Button>
        </form>

        {verification && !verification.valid ? (
          <p className="font-mono text-[11px] text-red-300">
            {REJECTIONS[verification.reason ?? 'unknown'] ?? `rejected: ${verification.reason}`}
            <span className="text-muted-foreground"> ({verification.source})</span>
          </p>
        ) : null}
        {verification?.valid ? (
          <p className="font-mono text-[11px] text-emerald-300">
            {verification.researcher?.name} · {verification.researcher?.experiments?.join(', ') || 'no experiments'} ·{' '}
            {verification.source}
          </p>
        ) : null}

        {subarray ? (
          <div className="space-y-2 border-t border-border/60 pt-3">
            <div className="flex items-center justify-between">
              <span className="label-tech">sub-array {subarray.id}</span>
              <Badge tone={running ? 'good' : scanning ? 'warn' : 'neutral'}>{subarray.scanState}</Badge>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {button(
                'start_scan',
                subarray.scanState === 'paused' ? 'resume scan' : 'start scan',
                () => void send(subarray.id, 'start_scan', true),
                // A scan without a target is refused, and the state arrives a
                // beat after set_target is acknowledged: wait for it rather
                // than letting the click bounce.
                running || subarray.targetLabel === 'no target',
              )}
              {button('pause_scan', 'pause', () => void send(subarray.id, 'pause_scan', true), !running)}
              {button('cancel_scan', 'cancel', () => void send(subarray.id, 'cancel_scan', true), !cancellable)}
            </div>

            {/* A locked control has to say why: greyed buttons otherwise read
                as "the researcher code was not enough". */}
            {!authorised ? (
              <p className="font-mono text-[11px] text-amber-300/90">
                every control stays locked until a researcher code is verified above.
              </p>
            ) : scanning ? (
              <p className="font-mono text-[11px] text-violet-300/90">
                scan {subarray.scanState}: start scan, target, frequency and schedule are locked until you pause or cancel —
                pause and cancel are live.
              </p>
            ) : subarray.targetLabel === 'no target' ? (
              <p className="font-mono text-[11px] text-amber-300/90">
                no target set: choose one below, then start the scan.
              </p>
            ) : null}

            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                const target = targets.find((candidate) => candidate.id === targetChoice);
                if (!target) {
                  setError('Pick a target from the list first.');
                  return;
                }
                void send(subarray.id, 'set_target', {
                  ra_rad: target.ra_rad,
                  dec_rad: target.dec_rad,
                  fov_rad: target.fov_rad,
                });
              }}
            >
              <select
                name="target"
                value={targetChoice}
                onChange={(event) => setTargetChoice(event.target.value)}
                disabled={!authorised || scanning}
                className="h-8 min-w-0 flex-1 rounded-sm border border-input bg-black/40 px-2 font-mono text-[11px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <option value="">
                  {targets.length === 0 ? 'catalogue unavailable' : 'choose a target…'}
                </option>
                {targets.map((target) => (
                  <option key={target.id} value={target.id}>
                    {target.name}
                  </option>
                ))}
              </select>
              <Button
                type="submit"
                size="sm"
                variant="outline"
                disabled={!authorised || scanning || busy !== null || targetChoice === ''}
              >
                set target
              </Button>
            </form>

            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                const ghz = readNumber(event.currentTarget, 'ghz');
                if (ghz !== null) void send(subarray.id, 'set_observation_frequency', Math.round(ghz * 1e9));
              }}
            >
              <input
                name="ghz"
                type="number"
                step="0.001"
                min="0.5"
                max="50"
                defaultValue={
                  subarray.observationFrequencyHz === null ? 1.42 : Number((subarray.observationFrequencyHz / 1e9).toFixed(3))
                }
                disabled={!authorised || scanning}
                className="h-8 w-full rounded-sm border border-input bg-black/40 px-2 font-mono text-[11px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              <span className="label-tech shrink-0">GHz</span>
              <Button type="submit" size="sm" variant="outline" disabled={!authorised || scanning || busy !== null}>
                set
              </Button>
            </form>

            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                const raw = String(new FormData(event.currentTarget).get('at') ?? '');
                const at = new Date(raw).getTime();
                if (Number.isFinite(at)) void send(subarray.id, 'schedule_scan', at);
              }}
            >
              <input
                name="at"
                type="datetime-local"
                disabled={!authorised || scanning}
                className="h-8 w-full rounded-sm border border-input bg-black/40 px-2 font-mono text-[11px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              <Button type="submit" size="sm" variant="outline" disabled={!authorised || scanning || busy !== null}>
                schedule
              </Button>
            </form>
          </div>
        ) : null}

        {dish ? (
          <div className="space-y-2 border-t border-border/60 pt-3">
            <div className="flex items-center justify-between">
              <span className="label-tech">dish {dish.id}</span>
              <span className="font-mono text-[10px] text-muted-foreground">
                {dish.subarray} · r{dish.row}c{dish.col}
              </span>
            </div>

            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                const degrees = readNumber(event.currentTarget, 'az');
                if (degrees !== null) void send(dish.id, 'adjust_azimuth', (degrees * Math.PI) / 180);
              }}
            >
              <span className="label-tech w-6 shrink-0">az</span>
              <input
                name="az"
                type="number"
                step="1"
                min="0"
                max="360"
                defaultValue={dish.azimuthRad === null ? 0 : Math.round((dish.azimuthRad * 180) / Math.PI)}
                className="h-7 w-full rounded-sm border border-input bg-black/40 px-2 font-mono text-[11px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              <Button type="submit" size="sm" variant="outline" disabled={!authorised || busy !== null}>
                slew
              </Button>
            </form>

            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                const degrees = readNumber(event.currentTarget, 'el');
                if (degrees !== null) void send(dish.id, 'adjust_elevation', (degrees * Math.PI) / 180);
              }}
            >
              <span className="label-tech w-6 shrink-0">el</span>
              <input
                name="el"
                type="number"
                step="1"
                min="5"
                max="90"
                defaultValue={dish.elevationRad === null ? 45 : Math.round((dish.elevationRad * 180) / Math.PI)}
                className="h-7 w-full rounded-sm border border-input bg-black/40 px-2 font-mono text-[11px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              <Button type="submit" size="sm" variant="outline" disabled={!authorised || busy !== null}>
                slew
              </Button>
            </form>

            <div className="flex flex-wrap gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={!authorised || busy !== null}
                onClick={() => void send(dish.id, 'enable_dish', !dish.enabled)}
              >
                {dish.enabled ? 'disable' : 'enable'}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!authorised || busy !== null}
                onClick={() => void send(dish.id, 'stow_dish', !dish.stowed)}
              >
                {dish.stowed ? 'release' : 'stow'}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!authorised || busy !== null}
                onClick={() => void send(dish.id, 'request_recalibration', true)}
              >
                recalibrate
              </Button>
            </div>

            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                const name = String(new FormData(event.currentTarget).get('group') ?? '').trim();
                if (name.length > 0) void send(dish.id, 'assign_subarray', name);
              }}
            >
              <select
                name="group"
                defaultValue={dish.subarray}
                className="h-7 w-full rounded-sm border border-input bg-black/40 px-2 font-mono text-[11px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {[...new Set([...subarrayIds, dish.subarray, 'main'])].map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
              <Button type="submit" size="sm" variant="outline" disabled={!authorised || busy !== null}>
                assign
              </Button>
            </form>
          </div>
        ) : (
          <p className="border-t border-border/60 pt-3 text-[11px] text-muted-foreground">
            Select a dish in the array to slew, stow, enable or recalibrate it.
          </p>
        )}

        {error ? <p className="font-mono text-[11px] text-red-300">{error}</p> : null}

        {lastCommand ? (
          <div
            className={cn(
              'rounded-sm border px-2 py-1.5',
              toneFor(lastCommand.state) === 'bad'
                ? 'border-red-500/40 bg-red-500/10'
                : toneFor(lastCommand.state) === 'good'
                  ? 'border-emerald-500/40 bg-emerald-500/10'
                  : 'border-border/70 bg-black/40',
            )}
          >
            <div className="flex items-center gap-2">
              <Badge tone={toneFor(lastCommand.state)}>{lastCommand.state}</Badge>
              <span className="font-mono text-[11px] text-foreground/85">
                {lastCommand.control} · {lastCommand.entity}
              </span>
              {lastCommand.progress !== null && lastCommand.progress < 1 ? (
                <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                  {Math.round(lastCommand.progress * 100)}%
                </span>
              ) : null}
            </div>
            <p className="mt-1 text-[11px] leading-snug text-muted-foreground">{lastCommand.message}</p>
          </div>
        ) : null}

        {commands.length > 0 ? (
          <div className="border-t border-border/60 pt-2">
            <p className="label-tech mb-1">recent commands</p>
            <ul className="max-h-32 divide-y divide-border/50 overflow-auto border border-border/50">
              {commands.slice(0, 6).map((record) => (
                <CommandLine key={`${record.commandId}-${record.state}`} record={record} />
              ))}
            </ul>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
