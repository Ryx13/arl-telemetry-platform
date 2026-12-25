import { useEffect, type ReactNode } from 'react';
import { BellRing, Compass, Database, Gauge, Keyboard, RadioTower, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

const SHORTCUTS = [
  { keys: '1 2 3', what: 'switch between the array, the weather stations and the power plant' },
  { keys: 'A', what: 'open the alert annunciator' },
  { keys: 'Esc', what: 'close whatever is open' },
  { keys: '?', what: 'this guide' },
];

const COMMAND_STATES = [
  { state: 'accepted', meaning: 'the service took the command and will act on it' },
  { state: 'in_progress', meaning: 'the service is working; the percentage comes from its own acks' },
  { state: 'completed', meaning: 'the service reported the work finished' },
  { state: 'blocked', meaning: 'a safeguard stopped it before it left the building, with the reason' },
  { state: 'rejected', meaning: 'the service refused it, or the researcher code was not cleared for it' },
  { state: 'timeout', meaning: 'nothing acknowledged it in time — the service is probably down' },
] as const;

const INGEST = [
  { label: 'broker', meaning: 'the platform\u2019s MQTT connection' },
  { label: 'rate / received', meaning: 'messages per second, and the total since start' },
  { label: 'stored', meaning: 'rows committed to SQLite' },
  { label: 'queue', meaning: 'telemetry waiting for the writer; it is bounded and drops the oldest' },
  { label: 'dropped', meaning: 'samples lost to backpressure — zero is the healthy value' },
  { label: 'gaps / parse errors', meaning: 'publisher sequence gaps, and messages that were not valid JSON' },
] as const;

/**
 * The operator guide.
 *
 * Everything a new operator needs in one place: what the three services are,
 * what the command states mean, where the researcher codes come from and what
 * the numbers along the bottom are counting. Reachable with `?`, closable with
 * `Esc`, and written for someone who has never seen the platform.
 */
export function HelpPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 backdrop-blur-sm sm:p-8" onMouseDown={onClose}>
      <div
        className="w-full max-w-3xl rounded-md border border-border bg-panel shadow-2xl"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-border/80 px-5 py-3">
          <div>
            <h2 className="font-mono text-sm font-semibold">Operator guide</h2>
            <p className="text-[11px] text-muted-foreground">
              Astro-Research Laboratory operations console — three services, one shell.
            </p>
          </div>
          <Button size="sm" variant="ghost" onClick={onClose} aria-label="Close the guide">
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="grid gap-5 px-5 py-4 md:grid-cols-2">
          <Section icon={RadioTower} title="The three services">
            <p>
              <strong className="text-foreground/90">RTA</strong> — the 100-dish array: dish health, sub-array scans and
              the reconstructed image.
            </p>
            <p>
              <strong className="text-foreground/90">LWM</strong> — five weather stations around the array, plus soiling,
              evaporation and lightning detection.
            </p>
            <p>
              <strong className="text-foreground/90">OPG</strong> — the solar, battery and diesel plant: supply mode,
              load, autonomy and fuel.
            </p>
            <p className="text-muted-foreground">
              Tabs carry their service&apos;s unresolved alert count; a grey panel means nothing has arrived yet.
            </p>
          </Section>

          <Section icon={Keyboard} title="Getting around">
            <dl className="space-y-1">
              {SHORTCUTS.map((shortcut) => (
                <div key={shortcut.keys} className="flex items-baseline gap-2">
                  <dt className="w-14 shrink-0">
                    <Badge tone="neutral" className="justify-center">
                      {shortcut.keys}
                    </Badge>
                  </dt>
                  <dd className="text-muted-foreground">{shortcut.what}</dd>
                </div>
              ))}
            </dl>
          </Section>

          <Section icon={Gauge} title="Sending a command">
            <p>
              Open a service tab, type a researcher code into <span className="text-foreground/90">Controls</span> and
              press verify. The badge turns green with the researcher&apos;s name; until then every button is locked.
            </p>
            <p className="text-muted-foreground">
              Codes are issued by the ARL register and are cleared per service, so a valid RTA code is refused on a
              weather control. The local mock API seeds the exam&apos;s <code className="text-foreground/80">researchers.csv</code>.
            </p>
            <dl className="mt-1 space-y-0.5">
              {COMMAND_STATES.map((row) => (
                <div key={row.state} className="flex items-baseline gap-2">
                  <dt className="w-24 shrink-0">
                    <Badge
                      tone={
                        row.state === 'completed' || row.state === 'accepted'
                          ? 'good'
                          : row.state === 'in_progress'
                            ? 'info'
                            : row.state === 'blocked'
                              ? 'warn'
                              : 'bad'
                      }
                      className="justify-center"
                    >
                      {row.state}
                    </Badge>
                  </dt>
                  <dd className="text-muted-foreground">{row.meaning}</dd>
                </div>
              ))}
            </dl>
          </Section>

          <Section icon={BellRing} title="Alerts">
            <p>
              A service raises a condition; the platform owns the operator workflow. <em>Acknowledge</em> claims an alert,{' '}
              <em>Resolve</em> closes it and <strong className="text-foreground/90">requires a cause</strong>.
            </p>
            <p className="text-muted-foreground">
              A cleared condition stays open until someone resolves it, so the count includes history that still needs a
              note. Filter by severity or service when a scan raises an alert per dish.
            </p>
            <p className="text-muted-foreground">Every action is signed with a researcher code and kept in the audit trail.</p>
          </Section>

          <Section icon={Compass} title="Replay">
            <p>
              <strong className="text-foreground/90">Replay</strong> moves a platform-wide cursor instead of faking the
              chart: the same service views are rebuilt from SQLite at that moment, alerts included.
            </p>
            <p className="text-muted-foreground">
              Play, pause, rewind, fast-forward and scrub at 1x to 60x. Controls are locked while a cursor is active —
              safeguards would otherwise be judged on stale telemetry. Press <em>live</em> to return.
            </p>
          </Section>

          <Section icon={Database} title="The numbers along the bottom">
            <dl className="space-y-0.5">
              {INGEST.map((row) => (
                <div key={row.label} className="flex items-baseline gap-2">
                  <dt className="w-24 shrink-0 font-mono text-[10px] uppercase tracking-[0.1em] text-foreground/80">
                    {row.label}
                  </dt>
                  <dd className="text-muted-foreground">{row.meaning}</dd>
                </div>
              ))}
            </dl>
          </Section>
        </div>

        <div className="border-t border-border/80 px-5 py-2.5 text-[11px] text-muted-foreground">
          No sign-in: the console shows everything the platform receives. Commands and alert actions are the only things
          that ask for a researcher.
        </div>
      </div>
    </div>
  );
}

function Section({
  icon: Icon,
  title,
  children,
}: {
  icon: typeof BellRing;
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="space-y-1.5 text-[11px] leading-relaxed">
      <h3 className="flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-primary/80">
        <Icon className="h-3.5 w-3.5" />
        {title}
      </h3>
      <div className="space-y-1.5">{children}</div>
    </section>
  );
}
