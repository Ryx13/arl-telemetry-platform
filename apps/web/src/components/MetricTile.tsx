import type { DerivedMetric } from '@arl/shared';
import { cn } from '@/lib/utils';

const TONE_TEXT = {
  good: 'text-emerald-300',
  warn: 'text-amber-300',
  bad: 'text-red-300',
  neutral: 'text-foreground',
} as const;

/** Background spine per intent, exported so progress bars match the tiles. */
export const TONE_BAR = {
  good: 'bg-emerald-400/60',
  warn: 'bg-amber-400/60',
  bad: 'bg-red-400/60',
  neutral: 'bg-primary/40',
} as const;

/**
 * One headline number.
 *
 * The intent the module attached to the metric is carried by a spine as well as
 * the number's colour, so "this reading is wrong" survives a glance — and the
 * meaning is in `title` for anyone who has not memorised the limits.
 */
export function MetricTile({ metric }: { metric: DerivedMetric }) {
  const intent = (metric.intent ?? 'neutral') as keyof typeof TONE_TEXT;

  return (
    <div
      className="relative overflow-hidden rounded-sm border border-border/70 bg-black/40 py-2 pl-3 pr-2.5"
      title={metric.hint}
    >
      <span className={cn('absolute inset-y-0 left-0 w-0.5', TONE_BAR[intent] ?? TONE_BAR.neutral)} aria-hidden />
      <p className="label-tech truncate" title={metric.label}>
        {metric.label}
      </p>
      <p className={cn('mt-1 font-mono text-lg tabular-nums leading-none', TONE_TEXT[intent] ?? TONE_TEXT.neutral)}>
        {metric.value}
        {metric.unit ? <span className="ml-1 text-[10px] text-muted-foreground">{metric.unit}</span> : null}
      </p>
    </div>
  );
}

/** A label/value row for the detail cards. `tone` is a text colour class. */
export function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2 border-b border-border/40 py-1 last:border-0">
      <span className="text-[10px] uppercase tracking-[0.1em] text-muted-foreground/80">{label}</span>
      <span className={cn('font-mono text-[11px] tabular-nums text-foreground/90', tone)}>{value}</span>
    </div>
  );
}
