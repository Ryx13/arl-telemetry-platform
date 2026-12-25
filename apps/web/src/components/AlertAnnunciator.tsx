import { useEffect, useState } from 'react';
import { BellOff, CheckCheck, Filter, ShieldCheck, SlidersHorizontal, X } from 'lucide-react';
import type { PlatformAlert } from '@arl/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { guidanceFor } from '@/lib/alertGuidance';
import { formatAge, formatDateTime } from '@/lib/format';
import { consoleStore, useConsole } from '@/lib/store';
import { cn } from '@/lib/utils';

const STORAGE_KEY = 'arl.researcher.code';

const SEVERITY_TONE = { critical: 'bad', warning: 'warn', info: 'info' } as const;

/**
 * Global alert annunciator.
 *
 * The services only publish a condition (`raised` / `cleared`); the operator
 * lifecycle -- acknowledge, then resolve with a cause -- lives here. Every
 * action is signed with a researcher code the ARL register accepts for the
 * service that raised the alert, and the audit trail beneath each row is the
 * platform's record of who did what and when.
 */
export function AlertAnnunciator({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { alerts, alertSummary } = useConsole();
  const [code, setCode] = useState(() => localStorage.getItem(STORAGE_KEY) ?? '');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A row that vanishes is ambiguous -- say what just happened, with a receipt.
  const [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<'active' | 'cleared' | 'resolved'>('active');
  const [severity, setSeverity] = useState<'all' | 'critical' | 'warning' | 'info'>('all');
  const [serviceFilter, setServiceFilter] = useState('all');

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (open) {
      setError(null);
      setNotice(null);
    }
  }, [open]);

  // A fault storm on one service fills the page, so a service filter asks the
  // server for that service's rows rather than filtering the page the browser
  // happens to hold. Refetched whenever an alert changes, so ack/resolve stay
  // visible in the filtered view.
  const [serviceRows, setServiceRows] = useState<PlatformAlert[] | null>(null);
  useEffect(() => {
    if (!open || serviceFilter === 'all') {
      setServiceRows(null);
      return;
    }
    let cancelled = false;
    const load = async () => {
      try {
        const payload = await api.get<{ alerts: PlatformAlert[] }>(
          `/api/alerts?service=${encodeURIComponent(serviceFilter)}`,
        );
        if (!cancelled) setServiceRows(payload.alerts);
      } catch {
        if (!cancelled) setServiceRows(null);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [open, serviceFilter, alerts]);

  if (!open) return null;

  const page = serviceFilter === 'all' || serviceRows === null ? alerts : serviceRows;
  // `active` is what an operator can act on now. A condition the service has
  // already cleared is not one of those, even though it still wants a sign-off:
  // a scan drops ~90 per-dish warnings a minute, and if they stay in the working
  // list they bury the criticals. They get their own bucket instead.
  const active = page.filter(
    (alert) => alert.handling !== 'resolved' && (alert.condition === 'raised' || alert.handling === 'acknowledged'),
  );
  const cleared = page.filter(
    (alert) => alert.handling === 'unacknowledged' && alert.condition === 'cleared',
  );
  const resolved = page.filter((alert) => alert.handling === 'resolved');
  const rows = view === 'active' ? active : view === 'cleared' ? cleared : resolved;

  // A scan raises one alert per dish, so the list is deliberately filterable:
  // an operator arriving during a fault storm needs the critical rows, not the
  // whole page. Every service gets a chip, even when a fault storm on another
  // service has pushed its rows past the page limit: hiding the chip would
  // read as "this service has no alerts".
  const serviceIds = [
    ...new Set([...alerts.map((alert) => alert.service), ...Object.keys(alertSummary?.byService ?? {})]),
  ].sort();
  const filtered = rows.filter(
    (alert) =>
      (severity === 'all' || alert.severity === severity) &&
      (serviceFilter === 'all' || alert.service === serviceFilter),
  );

  const act = async (alert: PlatformAlert, action: 'acknowledge' | 'resolve') => {
    const researcher = code.trim();
    const note = (notes[alert.key] ?? '').trim();
    if (researcher.length === 0) {
      setError('Enter your researcher code first.');
      return;
    }
    if (action === 'resolve' && note.length < 3) {
      setError('Record the cause before resolving this alert.');
      return;
    }
    setBusy(alert.key);
    setError(null);
    setNotice(null);
    try {
      const updated = await api.post<PlatformAlert>(`/api/alerts/${action}`, {
        key: alert.key,
        researcher,
        note,
      });
      localStorage.setItem(STORAGE_KEY, researcher);
      consoleStore.applyAlert(updated);
      setNotes((previous) => ({ ...previous, [alert.key]: '' }));
      setNotice(
        action === 'resolve'
          ? `resolved ${alert.service} ${alert.entity} ${alert.type} — cause recorded by ${updated.resolvedBy?.name ?? researcher}`
          : `acknowledged ${alert.service} ${alert.entity} ${alert.type} — ${updated.ackBy?.name ?? researcher}`,
      );
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-[2px]" onMouseDown={onClose}>
      <aside
        className="flex h-full w-full max-w-xl flex-col border-l border-border bg-black/95 shadow-2xl"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-border/80 px-4 py-3">
          <div>
            <h2 className="font-mono text-sm font-semibold tracking-[0.08em]">ALERT ANNUNCIATOR</h2>
            <p className="label-tech">
              {alertSummary
                ? `${alertSummary.unacknowledged} unacknowledged · ${alertSummary.acknowledged} acknowledged · ${alertSummary.resolved} resolved`
                : 'no alerts recorded'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex items-center rounded-sm border border-border/80 p-0.5">
              <Button
                size="sm"
                variant={view === 'active' ? 'default' : 'ghost'}
                onClick={() => setView('active')}
                title="Conditions the service is reporting now, plus anything already acknowledged"
              >
                Active ({active.length})
              </Button>
              <Button
                size="sm"
                variant={view === 'cleared' ? 'default' : 'ghost'}
                onClick={() => setView('cleared')}
                title="Conditions that have cleared but nobody has signed off"
              >
                Cleared ({cleared.length})
              </Button>
              <Button
                size="sm"
                variant={view === 'resolved' ? 'default' : 'ghost'}
                onClick={() => setView('resolved')}
              >
                Resolved ({resolved.length})
              </Button>
            </div>
            <Button size="sm" variant="ghost" onClick={onClose} aria-label="Close annunciator">
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        <div className="flex items-center gap-2 border-b border-border/60 px-4 py-2">
          <ShieldCheck className="h-3.5 w-3.5 text-primary/70" />
          <input
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder="researcher code"
            spellCheck={false}
            className="h-8 flex-1 rounded-sm border border-border/80 bg-black/60 px-2 font-mono text-xs outline-none focus:border-primary/60"
          />
          <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground">
            signs every action
          </span>
        </div>

        {error ? (
          <p className="border-b border-red-500/30 bg-red-500/10 px-4 py-2 font-mono text-[11px] text-red-300">{error}</p>
        ) : null}
        {notice ? (
          <p className="border-b border-emerald-500/30 bg-emerald-500/10 px-4 py-2 font-mono text-[11px] text-emerald-300">
            {notice}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-1.5 border-b border-border/60 px-4 py-2">
          <Filter className="mr-1 h-3.5 w-3.5 text-muted-foreground/70" />
          {(['all', 'critical', 'warning', 'info'] as const).map((level) => (
            <Chip key={level} active={severity === level} onClick={() => setSeverity(level)}>
              {level}
            </Chip>
          ))}
          <span className="mx-1 h-4 w-px bg-border" aria-hidden />
          {['all', ...serviceIds].map((id) => (
            <Chip key={id} active={serviceFilter === id} onClick={() => setServiceFilter(id)}>
              {id}
            </Chip>
          ))}
          <span className="ml-auto font-mono text-[10px] tabular-nums text-muted-foreground">
            {filtered.length} of {rows.length}
          </span>
        </div>

        <div className="flex-1 overflow-y-auto">
          {filtered.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
              <BellOff className="h-6 w-6" />
              <p className="font-mono text-xs">
                {rows.length === 0
                  ? view === 'resolved'
                    ? 'nothing resolved yet'
                    : view === 'cleared'
                      ? 'nothing cleared without a sign-off'
                      : 'no active alerts'
                  : 'nothing matches this filter'}
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-border/60">
              {filtered.map((alert) => (
                <li key={alert.key} className="px-4 py-3">
                  <div className="flex items-start gap-2">
                    <Badge tone={SEVERITY_TONE[alert.severity] ?? 'neutral'}>{alert.severity}</Badge>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <span className="font-mono text-[11px] uppercase tracking-[0.1em] text-primary/80">
                          {alert.service}
                        </span>
                        <span className="font-mono text-xs text-foreground/90">{alert.type}</span>
                        <span className="font-mono text-[10px] text-muted-foreground">{alert.entity}</span>
                      </div>
                      <p className="mt-0.5 text-xs text-foreground/80">{alert.message}</p>
                      <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">{alert.cause}</p>
                      {alert.handling !== 'resolved' ? (
                        <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                          <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground/70">next</span>
                          <span className="text-[11px] text-violet-200/85">{guidanceFor(alert).step}</span>
                          {guidanceFor(alert).control ? (
                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                consoleStore.focusService(alert.service, true);
                              }}
                              className="inline-flex items-center gap-1 rounded-sm border border-primary/40 px-1.5 py-0.5 font-mono text-[10px] text-primary/90 transition-colors hover:bg-primary/10"
                              title={`Open the ${alert.service} controls for ${guidanceFor(alert).control}`}
                            >
                              <SlidersHorizontal className="h-3 w-3" aria-hidden />
                              {alert.service} controls · {guidanceFor(alert).control}
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                      <p className="mt-1 font-mono text-[10px] text-muted-foreground/70">
                        raised {formatDateTime(alert.raisedTs)} · {formatAge(alert.raisedTs)}
                        {alert.clearedTs ? ` · condition cleared ${formatAge(alert.clearedTs)}` : ''}
                      </p>
                    </div>
                    <Badge tone={alert.handling === 'resolved' ? 'good' : alert.handling === 'acknowledged' ? 'info' : 'warn'}>
                      {alert.handling}
                    </Badge>
                  </div>

                  {alert.handling !== 'resolved' ? (
                    <div className="mt-2 flex flex-col gap-2 pl-1">
                      <div className="flex items-center gap-2">
                        <input
                          value={notes[alert.key] ?? ''}
                          onChange={(event) =>
                            setNotes((previous) => ({ ...previous, [alert.key]: event.target.value }))
                          }
                          placeholder={
                            alert.handling === 'acknowledged'
                              ? 'cause / action taken (required to resolve)'
                              : 'note (optional)'
                          }
                          className="h-8 flex-1 rounded-sm border border-border/80 bg-black/60 px-2 font-mono text-[11px] outline-none focus:border-primary/60"
                          title="Resolve needs a cause of at least three characters; acknowledge only needs a code."
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy === alert.key || alert.handling === 'acknowledged'}
                          onClick={() => void act(alert, 'acknowledge')}
                          title={
                            alert.handling === 'acknowledged'
                              ? 'Already acknowledged'
                              : 'Acknowledge this condition'
                          }
                        >
                          {alert.handling === 'acknowledged' ? 'Acknowledged' : 'Acknowledge'}
                        </Button>
                        <Button
                          size="sm"
                          disabled={busy === alert.key || alert.handling !== 'acknowledged'}
                          onClick={() => void act(alert, 'resolve')}
                          title={
                            alert.handling === 'acknowledged'
                              ? 'Record the cause and close this alert'
                              : 'Acknowledge this alert before resolving it'
                          }
                        >
                          <CheckCheck className="h-3.5 w-3.5" />
                          Resolve
                        </Button>
                      </div>
                      {alert.ackTs ? (
                        <p className="font-mono text-[10px] text-muted-foreground">
                          acknowledged {formatAge(alert.ackTs)} by {alert.ackBy?.name ?? '—'}
                          {alert.ackNote ? ` · ${alert.ackNote}` : ''}
                        </p>
                      ) : null}
                    </div>
                  ) : (
                    <p className="mt-2 pl-1 font-mono text-[10px] text-emerald-300/80">
                      resolved {formatDateTime(alert.resolvedTs ?? alert.raisedTs)} by{' '}
                      {alert.resolvedBy?.name ?? '—'}
                      {alert.resolveNote ? ` · ${alert.resolveNote}` : ''}
                    </p>
                  )}

                  {alert.audit.length > 0 ? (
                    <ol className={cn('mt-2 space-y-0.5 border-l border-border/60 pl-2')}>
                      {alert.audit.slice(-4).map((entry, index) => (
                        <li key={`${entry.ts}-${index}`} className="font-mono text-[10px] text-muted-foreground/70">
                          {formatAge(entry.ts)} · {entry.action}
                          {entry.actor ? ` · ${entry.actor.name}` : ''}
                          {entry.note ? ` · ${entry.note}` : ''}
                        </li>
                      ))}
                    </ol>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>
    </div>
  );
}

/** A filter pill: `all`, a severity, or a service id. */
function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'rounded-sm border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.1em] transition-colors',
        active
          ? 'border-primary/50 bg-primary/15 text-primary'
          : 'border-border/70 text-muted-foreground hover:border-border hover:text-foreground/80',
      )}
    >
      {children}
    </button>
  );
}