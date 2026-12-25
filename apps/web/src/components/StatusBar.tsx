import type { IngestStats } from '@arl/shared';
import { formatDuration, formatInt } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { ConnectionStatus } from '@/lib/store';

interface StatusBarProps {
  status: ConnectionStatus;
  ingest: IngestStats | null;
  serviceCount: number;
  alertCount: number;
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'good' | 'warn' | 'bad' }) {
  return (
    <span className="flex items-baseline gap-1.5">
      <span className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground/70">{label}</span>
      <span
        className={cn(
          'font-mono text-xs tabular-nums text-foreground/90',
          tone === 'bad' && 'text-red-300',
          tone === 'warn' && 'text-amber-300',
          tone === 'good' && 'text-emerald-300',
        )}
      >
        {value}
      </span>
    </span>
  );
}

/**
 * Bottom status strip: the raw health of the ingestion pipeline, always visible
 * so an operator can tell "the dashboard is empty" from "the dashboard is broken".
 */
export function StatusBar({ status, ingest, serviceCount, alertCount }: StatusBarProps) {
  const dropped = ingest?.dropped ?? 0;
  return (
    <footer className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 border-t border-border bg-panel/80 px-4 py-1.5 backdrop-blur">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
        <Stat
          label="broker"
          value={status === 'online' && ingest?.connected ? 'connected' : status}
          tone={status === 'online' && ingest?.connected ? 'good' : 'bad'}
        />
        <Stat label="rate" value={`${formatInt(ingest?.messagesPerSecond ?? 0)} msg/s`} />
        <Stat label="received" value={formatInt(ingest?.received ?? 0)} />
        <Stat label="stored" value={formatInt(ingest?.written ?? 0)} />
        <Stat label="queue" value={formatInt(ingest?.queueDepth ?? 0)} tone={(ingest?.queueDepth ?? 0) > 5000 ? 'warn' : undefined} />
        <Stat label="dropped" value={formatInt(dropped)} tone={dropped > 0 ? 'bad' : 'good'} />
        <Stat label="gaps" value={formatInt(ingest?.sequenceGaps ?? 0)} tone={(ingest?.sequenceGaps ?? 0) > 0 ? 'warn' : 'good'} />
        <Stat label="parse errors" value={formatInt(ingest?.parseErrors ?? 0)} tone={(ingest?.parseErrors ?? 0) > 0 ? 'warn' : 'good'} />
      </div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
        <Stat label="services" value={formatInt(serviceCount)} />
        <Stat label="alerts" value={formatInt(alertCount)} tone={alertCount > 0 ? 'bad' : 'good'} />
        <Stat label="uptime" value={formatDuration((ingest?.uptimeMs ?? 0) / 1000)} />
      </div>
    </footer>
  );
}
