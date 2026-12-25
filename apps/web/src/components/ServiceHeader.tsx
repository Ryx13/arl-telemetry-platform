import type { ReactNode } from 'react';
import type { ServiceDescriptor } from '@arl/shared';
import { Badge } from '@/components/ui/badge';
import { formatAge, formatInt } from '@/lib/format';
import { cn } from '@/lib/utils';

interface ServiceHeaderProps {
  service: ServiceDescriptor;
  online: boolean;
  activeAlerts: number;
  lastSampleTs: number | null;
  /** Seconds since the last sample; null when nothing ever arrived. */
  stalenessS: number | null;
  /** Service-specific badges (wind stow, load shed, supply mode ...). */
  children?: ReactNode;
}

/**
 * The identity bar every service view opens with.
 *
 * It answers the four questions an operator asks before reading any number:
 * which service this is, whether it is reachable, how stale the data is and
 * whether it is complaining. Everything else on the tab is detail.
 */
export function ServiceHeader({ service, online, activeAlerts, lastSampleTs, stalenessS, children }: ServiceHeaderProps) {
  // A service publishes on its own cadence (RTA every 120 s), so "stale" starts
  // well beyond that rather than at the next tick.
  const stale = stalenessS !== null && stalenessS > 120;

  return (
    <div className="corner-ticks flex flex-wrap items-center gap-3 rounded-md border border-border/80 bg-panel/60 px-4 py-2.5">
      <span className="h-9 w-1 shrink-0 rounded-full" style={{ backgroundColor: service.accent }} aria-hidden />
      <div className="mr-auto min-w-0">
        <h2 className="truncate font-mono text-sm font-semibold tracking-[0.06em]">{service.name}</h2>
        <p className="truncate text-[11px] text-muted-foreground">{service.description}</p>
      </div>

      {children}

      <Badge tone={online ? 'good' : 'bad'}>{online ? 'online' : 'offline'}</Badge>
      <Badge tone={activeAlerts > 0 ? 'warn' : 'good'}>
        {formatInt(activeAlerts)} {activeAlerts === 1 ? 'alert' : 'alerts'}
      </Badge>
      <span className={cn('font-mono text-[11px] tabular-nums', stale ? 'text-amber-300' : 'text-muted-foreground')}>
        updated {formatAge(lastSampleTs)}
      </span>
    </div>
  );
}
