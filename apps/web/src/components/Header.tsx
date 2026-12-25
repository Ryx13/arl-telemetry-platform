import { Activity, BellRing, HelpCircle, RadioTower } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { formatClock } from '@/lib/format';
import type { ConnectionStatus } from '@/lib/store';

interface HeaderProps {
  status: ConnectionStatus;
  /** The platform's own MQTT link: the socket can be healthy over a dead broker. */
  brokerConnected: boolean;
  ingestRate: number;
  alertCount: number;
  criticalCount: number;
  serverTime: number;
  /** Opens the annunciator; the badge is the operator's entry point. */
  onAlerts: () => void;
  /** Opens the operator guide. */
  onHelp: () => void;
}

const STATUS_COPY: Record<ConnectionStatus, { label: string; dot: string; text: string }> = {
  online: { label: 'Live', dot: 'bg-emerald-400', text: 'text-emerald-300' },
  connecting: { label: 'Connecting', dot: 'bg-amber-400', text: 'text-amber-300' },
  offline: { label: 'Offline', dot: 'bg-red-500', text: 'text-red-300' },
};

export function Header({ status, brokerConnected, ingestRate, alertCount, criticalCount, serverTime, onAlerts, onHelp }: HeaderProps) {
  // A live socket is not a live picture: when the broker link is down the
  // console still renders, but nothing new will arrive. Say which one broke.
  const copy = status === 'online' && !brokerConnected
    ? { label: 'Broker down', dot: 'bg-red-500', text: 'text-red-300' }
    : STATUS_COPY[status];
  return (
    <header className="flex items-center justify-between gap-4 border-b border-border/80 bg-black/70 px-4 py-2.5 backdrop-blur">
      <div className="flex items-center gap-3">
        <div className="relative grid h-9 w-9 place-items-center rounded-sm border border-primary/40 bg-primary/10">
          <RadioTower className="h-4 w-4 text-primary" />
          <span className="absolute -right-px -top-px h-1.5 w-1.5 border-r border-t border-primary" />
          <span className="absolute -bottom-px -left-px h-1.5 w-1.5 border-b border-l border-primary" />
        </div>
        <div className="leading-tight">
          <p className="font-mono text-[9px] uppercase tracking-[0.22em] text-muted-foreground/80">
            Astro-Research Laboratory
          </p>
          <h1 className="font-mono text-[15px] font-semibold tracking-[0.02em] text-foreground">
            Operations Console
          </h1>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <span className="hidden items-center gap-1.5 rounded-sm border border-border/80 px-2 py-1 font-mono text-[11px] text-muted-foreground sm:flex">
          <Activity className="h-3.5 w-3.5 text-primary/70" />
          <span className="tabular-nums text-foreground/90">{ingestRate}</span> msg/s
        </span>

        <span
          className={cn(
            'flex items-center gap-1.5 rounded-sm border border-border/80 px-2 py-1 font-mono text-[11px] uppercase tracking-[0.12em]',
            copy.text,
          )}
        >
          <span className={cn('h-1.5 w-1.5 rounded-full', copy.dot, (status !== 'online' || !brokerConnected) && 'animate-pulse-soft')} />
          {copy.label}
        </span>

        <button
          type="button"
          onClick={onHelp}
          className="rounded-sm border border-border/80 p-1.5 text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
          title="Operator guide (press ?)"
          aria-label="Open the operator guide"
        >
          <HelpCircle className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={onAlerts}
          className="rounded-sm transition-opacity hover:opacity-80"
          title="Open the alert annunciator (press A)"
        >
          <Badge tone={criticalCount > 0 ? 'bad' : alertCount > 0 ? 'warn' : 'good'} className="gap-1.5">
            <BellRing className="h-3 w-3" />
            {alertCount} active
          </Badge>
        </button>

        <span className="font-mono text-xs tabular-nums text-muted-foreground">{formatClock(serverTime)}</span>
      </div>
    </header>
  );
}
