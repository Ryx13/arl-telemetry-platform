import { useEffect, useState } from 'react';
import { Clock, FastForward, Pause, Play, RadioTower, RotateCcw, Rewind } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { formatClock, formatDuration } from '@/lib/format';
import { consoleStore, useConsole } from '@/lib/store';
import { cn } from '@/lib/utils';

const SPEEDS = [1, 5, 20, 60];

/** `datetime-local` wants a local wall clock string, not an ISO instant. */
function localInput(ts: number): string {
  return new Date(ts - new Date(ts).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/**
 * Replay transport.
 *
 * The bar only steers the server's cursor; the dashboard keeps rendering the
 * same service views, which the platform now sources from SQLite at that
 * cursor. Every button is a socket message, so nothing here can drift out of
 * step with the frames the other operators see.
 */
export function ReplayBar() {
  const { replay, replayEvents } = useConsole();
  const [scrub, setScrub] = useState<number | null>(null);
  // The period picker starts on the last quarter hour and follows the recorded
  // extent until the operator types a range of their own.
  const [range, setRange] = useState<{ from: string; to: string }>({ from: '', to: '' });

  // A new cursor from the server (playback) always wins over a finished drag.
  useEffect(() => {
    setScrub(null);
  }, [replay?.active, replay?.playing]);

  useEffect(() => {
    const toTs = replay?.dataToTs;
    if (toTs === null || toTs === undefined || range.from !== '') return;
    setRange({ from: localInput(toTs - 15 * 60_000), to: localInput(toTs) });
  }, [replay?.dataToTs, range.from]);

  const span = replay ? Math.max(0, replay.toTs - replay.fromTs) : 0;

  if (!replay || !replay.active) {
    const dataFrom = replay?.dataFromTs ?? null;
    const dataTo = replay?.dataToTs ?? null;
    const hasData = dataFrom !== null && dataTo !== null;
    const fromTs = range.from === '' ? NaN : Date.parse(range.from);
    const toTs = range.to === '' ? NaN : Date.parse(range.to);
    const rangeValid = Number.isFinite(fromTs) && Number.isFinite(toTs) && toTs > fromTs;

    return (
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 bg-black/40 px-4 py-1.5">
        <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground">
          <RadioTower className="h-3 w-3 text-emerald-400" />
          live telemetry
          {dataFrom !== null && dataTo !== null ? (
            <span className="normal-case tracking-normal text-muted-foreground/70">
              · {formatDuration(Math.round((dataTo - dataFrom) / 1000))} recorded
            </span>
          ) : null}
        </div>

        {/* A review of this morning is not the last fifteen minutes: the period
            is the operator's to choose, bounded by what was actually recorded. */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">period</span>
          <input
            type="datetime-local"
            value={range.from}
            min={dataFrom === null ? undefined : localInput(dataFrom)}
            max={dataTo === null ? undefined : localInput(dataTo)}
            onChange={(event) => setRange((previous) => ({ ...previous, from: event.target.value }))}
            className="h-7 rounded-sm border border-border bg-black/60 px-1.5 font-mono text-[11px] text-foreground"
            aria-label="Replay from"
            title="Start of the period to replay"
          />
          <span className="font-mono text-[10px] text-muted-foreground">→</span>
          <input
            type="datetime-local"
            value={range.to}
            min={dataFrom === null ? undefined : localInput(dataFrom)}
            max={dataTo === null ? undefined : localInput(dataTo)}
            onChange={(event) => setRange((previous) => ({ ...previous, to: event.target.value }))}
            className="h-7 rounded-sm border border-border bg-black/60 px-1.5 font-mono text-[11px] text-foreground"
            aria-label="Replay to"
            title="End of the period to replay"
          />
          <Button size="sm" variant="outline" onClick={() => consoleStore.replayRange(fromTs, toTs)} disabled={!rangeValid || !hasData}>
            <Clock className="h-3.5 w-3.5" />
            replay period
          </Button>
          <Button size="sm" onClick={() => consoleStore.replay('start')} disabled={!hasData} title="Replay the last fifteen minutes">
            <Clock className="h-3.5 w-3.5" />
            last 15 min
          </Button>
        </div>
      </div>
    );
  }

  const cursor = scrub ?? replay.cursorTs;
  const progress = span > 0 ? ((cursor - replay.fromTs) / span) * 100 : 0;
  const commit = () => {
    if (scrub !== null) consoleStore.replaySeek(scrub);
    setScrub(null);
  };

  return (
    <div className="border-b border-sky-500/30 bg-sky-500/5 px-4 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="info" className="gap-1">
          <Clock className="h-3 w-3" />
          replay
        </Badge>

        <Button
          size="sm"
          variant={replay.direction === -1 ? 'secondary' : 'outline'}
          onClick={() => consoleStore.replayDirection(-1)}
          title="Play backwards"
        >
          <Rewind className="h-3.5 w-3.5" />
        </Button>

        <Button
          size="sm"
          variant={replay.playing ? 'secondary' : 'default'}
          onClick={() => consoleStore.replay(replay.playing ? 'pause' : 'play')}
          title={replay.playing ? 'Pause' : 'Play'}
        >
          {replay.playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
          {replay.playing ? 'pause' : 'play'}
        </Button>

        <Button
          size="sm"
          variant={replay.direction === 1 ? 'secondary' : 'outline'}
          onClick={() => consoleStore.replayDirection(1)}
          title="Play forwards"
        >
          <FastForward className="h-3.5 w-3.5" />
        </Button>

        <label className="flex items-center gap-1 font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
          speed
          <select
            value={replay.speed}
            onChange={(event) => consoleStore.replaySpeed(Number(event.target.value))}
            className="h-7 rounded-sm border border-border bg-black/60 px-1 font-mono text-[11px] text-foreground"
          >
            {SPEEDS.map((speed) => (
              <option key={speed} value={speed}>
                {speed}x
              </option>
            ))}
          </select>
        </label>

        <div className="flex min-w-[240px] flex-1 items-center gap-2">
          <input
            type="range"
            min={replay.fromTs}
            max={replay.toTs}
            step={1_000}
            value={cursor}
            onChange={(event) => setScrub(Number(event.target.value))}
            onPointerUp={commit}
            onKeyUp={commit}
            className="h-1.5 flex-1 cursor-pointer appearance-none rounded-full bg-border accent-sky-400"
            aria-label="Replay cursor"
          />
          <span className="w-16 shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">{Math.round(progress)}%</span>
        </div>

        <span className="font-mono text-[11px] tabular-nums text-sky-200/90">{formatClock(cursor)}</span>
        <span className="font-mono text-[10px] text-muted-foreground/80">
          {formatClock(replay.fromTs)} → {formatClock(replay.toTs)}
        </span>

        <Button
          size="sm"
          variant="outline"
          onClick={() => consoleStore.replay('stop')}
          title="Leave replay and return to live data"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          live
        </Button>
      </div>

      <p className={cn('mt-1 font-mono text-[10px] uppercase tracking-[0.1em] text-amber-300/80')}>
        replay cursor {formatClock(cursor)} · controls are disabled while reviewing history
      </p>

      {/* The frame's caption: what changed in the minute before the cursor.
          Without this a replayed panel moves with no explanation. */}
      <p className="mt-1 truncate font-mono text-[10px] text-muted-foreground/80">
        {replayEvents.length === 0
          ? 'no events in the minute before this cursor'
          : replayEvents
              .slice(-3)
              .map((event) => `${formatClock(event.ts)} ${event.service} ${event.summary}`)
              .join('  ·  ')}
      </p>
    </div>
  );
}
