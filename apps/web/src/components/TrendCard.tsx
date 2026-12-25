import { useEffect, useState } from 'react';
import {
  Chart as ChartJS,
  Filler,
  Legend,
  LinearScale,
  LineElement,
  PointElement,
  Tooltip,
  type ChartOptions,
} from 'chart.js';
import { Line } from 'react-chartjs-2';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { api } from '@/lib/api';
import { formatClock, formatNumber } from '@/lib/format';

ChartJS.register(LineElement, PointElement, LinearScale, Filler, Legend, Tooltip);

/** One plotted field. `entity` pins a station/dish; omit it for a service-wide stream. */
export interface TrendSeriesSpec {
  label: string;
  field: string;
  entity?: string;
  color: string;
  dashed?: boolean;
}

interface SeriesResponse {
  unit: string | null;
  bucketMs: number;
  sampleCount: number;
  points: { ts: number; value: number | null }[];
}

interface TrendCardProps {
  service: string;
  title: string;
  /** Stream name as published in `$topology`, e.g. `weather` or `power`. */
  stream: string;
  minutes: number;
  series: TrendSeriesSpec[];
  height?: number;
}

const AXIS = '#8a8a96';
const GRID = 'rgba(139, 92, 246, 0.10)';

/**
 * A bucketed history straight out of SQLite.
 *
 * The metric tiles answer "what is it now"; a chart is the only thing that
 * answers "is this the same as ten minutes ago" — which is how an operator
 * tells a drift from a spike. Buckets come pre-aggregated from
 * `/api/services/:id/series`, so the browser never sees raw rows.
 */
export function TrendCard({ service, title, stream, minutes, series, height = 150 }: TrendCardProps) {
  const [results, setResults] = useState<Record<string, SeriesResponse>>({});
  const [error, setError] = useState<string | null>(null);

  // The array literal is a new object on every render; its contents are what
  // actually matter, so the effect keys off this signature instead.
  const signature = series.map((spec) => `${spec.field}:${spec.entity ?? ''}`).join('|');

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const next: Record<string, SeriesResponse> = {};
        for (const spec of series) {
          const params = new URLSearchParams({
            stream,
            field: spec.field,
            minutes: String(minutes),
            buckets: '120',
          });
          if (spec.entity) params.set('entity', spec.entity);
          next[`${spec.field}:${spec.entity ?? ''}`] = await api.get<SeriesResponse>(
            `/api/services/${service}/series?${params.toString()}`,
          );
        }
        if (!cancelled) {
          setResults(next);
          setError(null);
        }
      } catch (failure) {
        if (!cancelled) setError((failure as Error).message);
      }
    };

    void load();
    const timer = setInterval(() => void load(), 5_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, stream, minutes, signature]);

  const unit = results[`${series[0]?.field}:${series[0]?.entity ?? ''}`]?.unit ?? null;
  const points = series.map((spec) => results[`${spec.field}:${spec.entity ?? ''}`]?.points ?? []);
  const latest = points[0]?.at(-1)?.value ?? null;

  const data = {
    datasets: series.map((spec, index) => ({
      label: spec.label,
      data: (points[index] ?? [])
        .filter((point) => point.value !== null)
        .map((point) => ({ x: point.ts, y: point.value as number })),
      borderColor: spec.color,
      backgroundColor: `${spec.color}22`,
      borderWidth: 1.5,
      borderDash: spec.dashed ? [4, 3] : undefined,
      pointRadius: 0,
      pointHoverRadius: 3,
      tension: 0.25,
      fill: series.length === 1,
    })),
  };

  const options: ChartOptions<'line'> = {
    animation: false,
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'nearest', intersect: false },
    layout: { padding: 0 },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: 'rgba(10, 8, 16, 0.94)',
        borderColor: 'rgba(139, 92, 246, 0.5)',
        borderWidth: 1,
        titleFont: { family: 'monospace', size: 10 },
        bodyFont: { family: 'monospace', size: 10 },
        callbacks: {
          title: (items) => (items[0] ? formatClock(items[0].parsed.x) : ''),
          label: (item) => ` ${item.dataset.label} ${formatNumber(item.parsed.y, 1)}${unit ? ` ${unit}` : ''}`,
        },
      },
    },
    scales: {
      x: {
        type: 'linear',
        grid: { color: GRID, drawTicks: false },
        border: { display: false },
        ticks: {
          color: AXIS,
          font: { family: 'monospace', size: 9 },
          maxTicksLimit: 5,
          callback: (value) => formatClock(Number(value)),
        },
      },
      y: {
        grid: { color: GRID, drawTicks: false },
        border: { display: false },
        ticks: { color: AXIS, font: { family: 'monospace', size: 9 }, maxTicksLimit: 4 },
      },
    },
  };

  const empty = series.every((_, index) => (points[index] ?? []).length === 0);

  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <span className="flex items-center gap-3 font-mono text-[10px] text-muted-foreground">
          {series.map((spec) => (
            <span key={`${spec.field}-${spec.entity ?? ''}`} className="flex items-center gap-1">
              <span className="h-0.5 w-3 rounded-full" style={{ backgroundColor: spec.color }} />
              {spec.label}
            </span>
          ))}
          {latest === null ? null : (
            <span className="tabular-nums text-foreground/90">
              {formatNumber(latest, 1)}
              {unit ? ` ${unit}` : ''}
            </span>
          )}
        </span>
      </CardHeader>
      <CardContent>
        <div style={{ height }} className="relative">
          {empty ? (
            <div className="flex h-full items-center justify-center font-mono text-[10px] text-muted-foreground/70">
              {error ?? `waiting for ${stream} history — the stream reports on its own period`}
            </div>
          ) : (
            <Line data={data} options={options} />
          )}
        </div>
        <p className="mt-1 flex items-center justify-between font-mono text-[10px] text-muted-foreground/70">
          <span>
            last {minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`} · {points[0]?.length ?? 0} buckets
          </span>
          <span>{error ? 'series unavailable' : '5 s refresh'}</span>
        </p>
      </CardContent>
    </Card>
  );
}
