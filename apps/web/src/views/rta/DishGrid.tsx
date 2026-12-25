import { useState } from 'react';
import type { RtaDishView } from '@arl/shared';
import { cn } from '@/lib/utils';
import { formatNumber } from '@/lib/format';

type Tone = 'ok' | 'scanning' | 'warn' | 'bad' | 'stow' | 'off';

const TONE_CLASS: Record<Tone, string> = {
  ok: 'border-emerald-500/40 bg-emerald-500/25 hover:border-emerald-400/70',
  scanning: 'border-primary bg-primary/50 animate-pulse-soft',
  warn: 'border-amber-500/50 bg-amber-500/30',
  bad: 'border-red-500/60 bg-red-500/50',
  stow: 'border-amber-600/40 bg-amber-600/20',
  off: 'border-border/60 bg-muted/30',
};

const TONE_LABEL: Record<Tone, string> = {
  ok: 'in service',
  scanning: 'scanning',
  warn: 'no contact',
  bad: 'fault',
  stow: 'stowed',
  off: 'disabled',
};

const LEGEND: { tone: Tone; label: string }[] = [
  { tone: 'ok', label: 'in service' },
  { tone: 'scanning', label: 'scanning' },
  { tone: 'stow', label: 'stowed' },
  { tone: 'warn', label: 'disabled / no contact' },
  { tone: 'bad', label: 'fault' },
];

/** One cell's state, in the order that matters to an operator. */
function toneFor(dish: RtaDishView): Tone {
  if (dish.faultCode !== 'none') return 'bad';
  if (!dish.enabled) return 'off';
  if (dish.stowed) return 'stow';
  if (dish.scanId) return 'scanning';
  return dish.status ? 'ok' : 'warn';
}

interface DishGridProps {
  dishes: RtaDishView[];
  selected: string | null;
  onSelect: (id: string) => void;
}

/**
 * The physical array: one cell per dish, laid out by the `row`/`col` the
 * topology publishes. At a glance this is the only view that answers "where is
 * the problem", which is why it leads the RTA tab.
 */
export function DishGrid({ dishes, selected, onSelect }: DishGridProps) {
  const columns = Math.max(1, ...dishes.map((dish) => dish.col + 1));
  // A native tooltip takes a second to appear and cannot be read from a
  // screenshot, so the hovered cell is also named in the line above the grid.
  const [hovered, setHovered] = useState<string | null>(null);
  const readout =
    dishes.find((dish) => dish.id === hovered) ?? dishes.find((dish) => dish.id === selected) ?? null;

  return (
    <div className="space-y-2">
      {/* Exactly one line, always: a readout that grew would push the grid down
          under the cursor, fire a mouseleave, and the name would flicker. */}
      <div className="h-[18px] overflow-hidden whitespace-nowrap font-mono text-[10px] leading-[18px] text-muted-foreground">
        {readout ? (
          <span className="block truncate">
            <span className="text-[11px] text-foreground/90">{readout.id}</span>
            {' · '}
            {readout.subarray}
            {' · '}r{readout.row}c{readout.col}
            {' · '}
            {TONE_LABEL[toneFor(readout)]}
            {' · '}
            {readout.temperatureK === null ? 'no temperature' : `${formatNumber(readout.temperatureK, 1)} K`}
            {' · '}
            {readout.powerW === null ? 'no power' : `${formatNumber(readout.powerW, 0)} W`}
            {readout.faultCode === 'none' ? null : <span className="text-red-300">{' · '}fault {readout.faultCode}</span>}
          </span>
        ) : (
          <span>hover or click a dish to name it</span>
        )}
      </div>
      <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
        {dishes.map((dish) => {
          const tone = toneFor(dish);
          const isSelected = selected === dish.id;
          return (
            <button
              key={dish.id}
              type="button"
              onClick={() => onSelect(dish.id)}
              onMouseEnter={() => setHovered(dish.id)}
              onMouseLeave={() => setHovered(null)}
              onFocus={() => setHovered(dish.id)}
              onBlur={() => setHovered(null)}
              title={[
                dish.id,
                `sub-array ${dish.subarray}`,
                dish.temperatureK === null ? 'no temperature' : `${formatNumber(dish.temperatureK, 1)} K`,
                dish.powerW === null ? 'no power' : `${formatNumber(dish.powerW, 0)} W`,
                dish.faultCode === 'none' ? 'no fault' : `fault: ${dish.faultCode}`,
                dish.scanId ? `scanning ${dish.scanId}` : 'idle',
              ].join(' · ')}
              className={cn(
                'aspect-square rounded-[2px] border transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary',
                TONE_CLASS[tone],
                isSelected && 'ring-1 ring-primary ring-offset-1 ring-offset-background',
              )}
            >
              <span className="sr-only">{dish.id}</span>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {LEGEND.map((entry) => (
          <span key={entry.tone} className="flex items-center gap-1.5">
            <span className={cn('h-2 w-2 rounded-[1px] border', TONE_CLASS[entry.tone])} />
            <span className="label-tech">{entry.label}</span>
          </span>
        ))}
      </div>
    </div>
  );
}
