import { useEffect, useState } from 'react';
import type {
  RtaDishView,
  RtaSnapshot,
  RtaSubarrayView,
  ServiceDescriptor,
  Target,
} from '@arl/shared';
import { MetricTile, Stat, TONE_BAR } from '@/components/MetricTile';
import { ServiceHeader } from '@/components/ServiceHeader';
import { TrendCard } from '@/components/TrendCard';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { api } from '@/lib/api';
import { formatAge, formatDateTime, formatDuration, formatInt, formatNumber } from '@/lib/format';
import { consoleStore, useConsole } from '@/lib/store';
import { cn } from '@/lib/utils';
import { RawServiceView } from '../RawServiceView';
import { DishGrid } from './DishGrid';
import { RtaControls } from './RtaControls';
import { ScanImagePanel } from './ScanImagePanel';

function SubarrayCard({ subarray }: { subarray: RtaSubarrayView }) {
  const tone =
    subarray.scanState === 'running'
      ? 'good'
      : subarray.scanState === 'paused' || subarray.scanState === 'scheduled'
        ? 'warn'
        : 'neutral';
  return (
    <div className="rounded-sm border border-border/70 bg-black/30 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-xs text-foreground/90">{subarray.id}</span>
        <Badge tone={tone}>{subarray.scanState}</Badge>
      </div>

      <p className="mt-1 truncate text-[11px] text-muted-foreground" title={subarray.targetLabel}>
        target · {subarray.targetLabel}
      </p>

      <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-muted/60">
        <div
          className={cn('h-full transition-[width] duration-500', TONE_BAR[tone])}
          style={{ width: `${Math.min(100, Math.max(0, subarray.progress * 100))}%` }}
        />
      </div>

      <div className="mt-1.5">
        <Stat label="members" value={formatInt(subarray.members.length)} />
        <Stat label="progress" value={`${Math.round(subarray.progress * 100)}%`} />
        <Stat label="image" value={`${subarray.imageCoveragePct}%`} />
        <Stat label="samples" value={formatInt(subarray.samples)} />
        <Stat label="mean snr" value={subarray.meanSnrDb === null ? '--' : `${formatNumber(subarray.meanSnrDb, 1)} dB`} />
        <Stat
          label="band"
          value={subarray.bandHz === null ? '--' : `${formatNumber(subarray.bandHz / 1e9, 3)} GHz`}
        />
        <Stat
          label="next scan"
          value={subarray.nextScanTs === null ? 'not scheduled' : formatDateTime(subarray.nextScanTs)}
        />
        {subarray.expectedDurationS !== null ? (
          <Stat label="duration" value={formatDuration(subarray.expectedDurationS)} />
        ) : null}
      </div>
    </div>
  );
}

function DishDetail({ dish }: { dish: RtaDishView }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Dish {dish.id}</CardTitle>
        <Badge tone={dish.faultCode === 'none' ? (dish.status ? 'good' : 'warn') : 'bad'}>
          {dish.faultCode === 'none' ? (dish.stowed ? 'stowed' : dish.status ? 'in service' : 'out') : dish.faultCode}
        </Badge>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-2 gap-x-4">
          <Stat label="temperature" value={dish.temperatureK === null ? '--' : `${formatNumber(dish.temperatureK, 1)} K`} />
          <Stat label="receiver" value={dish.systemTemperatureK === null ? '--' : `${formatNumber(dish.systemTemperatureK, 1)} K`} />
          <Stat label="power" value={dish.powerW === null ? '--' : `${formatInt(dish.powerW)} W`} />
          <Stat
            label="azimuth"
            value={dish.azimuthRad === null ? '--' : `${formatNumber((dish.azimuthRad * 180) / Math.PI, 1)}°`}
          />
          <Stat
            label="elevation"
            value={dish.elevationRad === null ? '--' : `${formatNumber((dish.elevationRad * 180) / Math.PI, 1)}°`}
          />
          <Stat label="sub-array" value={dish.subarray} />
          <Stat label="scan" value={dish.scanId ?? 'idle'} />
          <Stat label="last seen" value={formatAge(dish.lastSeenTs)} />
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * RTA operator panel.
 *
 * Ordered by what an operator needs first: is the array healthy (metrics, dish
 * grid), what is it observing (sub-arrays, image), and only then the controls.
 */
export function RtaView({ service }: { service: ServiceDescriptor }) {
  const state = useConsole();
  const snapshot = state.snapshots.rta as RtaSnapshot | undefined;
  const [selectedDish, setSelectedDish] = useState<string | null>(null);
  const [targets, setTargets] = useState<Target[]>([]);

  useEffect(() => {
    void consoleStore.loadCommands('rta');
    api
      .get<Target[]>('/api/targets')
      .then(setTargets)
      .catch(() => setTargets([]));
  }, []);

  // Nothing has ever arrived: let the generic shell explain that, with the
  // exact topic and the command that starts the service.
  if (!snapshot || (snapshot.dishes.length === 0 && snapshot.stalenessS === null)) {
    return <RawServiceView service={service} />;
  }

  const dish = snapshot.dishes.find((candidate) => candidate.id === selectedDish) ?? null;
  const subarray =
    snapshot.subarrays.find((candidate) => (dish ? candidate.members.includes(dish.id) : false)) ?? snapshot.subarrays[0];
  const histogramMax = Math.max(1, ...snapshot.temperatureHistogram.map((bucket) => bucket.count));
  const faults = Object.entries(snapshot.faultCounts).sort((left, right) => right[1] - left[1]);

  return (
    <div className="space-y-3">
      <ServiceHeader
        service={service}
        online={snapshot.online}
        activeAlerts={state.alertSummary?.byService[service.id] ?? snapshot.activeAlerts}
        lastSampleTs={snapshot.lastSampleTs}
        stalenessS={snapshot.stalenessS}
      >
        {snapshot.windStow ? <Badge tone="warn">wind stow</Badge> : null}
        <Badge tone="neutral">{snapshot.dishes.length} dishes</Badge>
      </ServiceHeader>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
        {snapshot.metrics.map((metric) => (
          <MetricTile key={metric.key} metric={metric} />
        ))}
      </div>

      {/* A tile says what the array is doing now; only a trend says whether
          it is the same as ten minutes ago. The mean stays on the chart so a
          dish is read against the array, not in isolation. */}
      <div className="grid gap-3 xl:grid-cols-2">
        <TrendCard
          service="rta"
          title={selectedDish ? `Dish against the array · ${selectedDish}` : 'Array trend · mean dish temperature'}
          stream="normal"
          minutes={60}
          series={[
            { label: 'array mean', field: 'temperature_k', color: '#7c3aed' },
            ...(selectedDish
              ? [{ label: selectedDish, field: 'temperature_k', entity: selectedDish, color: '#f0abfc' }]
              : []),
          ]}
        />
        <TrendCard
          service="rta"
          title="Scan quality · signal to noise"
          stream="scan"
          minutes={60}
          series={[{ label: 'SNR', field: 'snr_db', color: '#c4b5fd' }]}
        />
      </div>

      <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,390px)]">
        <div className="space-y-3">
          <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <Card>
              <CardHeader>
                <CardTitle>Array</CardTitle>
                <span className="label-tech">
                  {snapshot.activeDishes}/{snapshot.dishes.length} in service
                </span>
              </CardHeader>
              <CardContent>
                <DishGrid dishes={snapshot.dishes} selected={selectedDish} onSelect={setSelectedDish} />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Scan image</CardTitle>
                <span className="label-tech">
                  {snapshot.image ? `${snapshot.image.gridSize}² grid` : 'idle'}
                </span>
              </CardHeader>
              <CardContent className="space-y-2">
                <ScanImagePanel image={snapshot.image} />
                {snapshot.image ? (
                  <div className="grid grid-cols-2 gap-x-4">
                    <Stat label="scan" value={snapshot.image.scanId} />
                    <Stat label="sub-array" value={snapshot.image.subarray} />
                    <Stat label="samples" value={formatInt(snapshot.image.samples)} />
                    <Stat label="coverage" value={`${snapshot.image.coveragePct}%`} />
                    <Stat
                      label="scale"
                      value={`${formatNumber(snapshot.image.scale.min, 1)} – ${formatNumber(snapshot.image.scale.max, 1)}`}
                    />
                    <Stat
                      label="band"
                      value={snapshot.image.bandHz === null ? '--' : `${formatNumber(snapshot.image.bandHz / 1e9, 3)} GHz`}
                    />
                  </div>
                ) : (
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    Pixels are the mean signal strength of every sample that lands on them, mapped from pointing
                    offsets with the field of view from the scan&apos;s start event.
                  </p>
                )}
              </CardContent>
            </Card>
          </div>

          <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <Card>
              <CardHeader>
                <CardTitle>Dish temperature</CardTitle>
                <span className="label-tech">275 – 355 K</span>
              </CardHeader>
              <CardContent>
                <div className="flex h-24 items-end gap-[2px]">
                  {snapshot.temperatureHistogram.map((bucket) => (
                    <div
                      key={bucket.bucket}
                      className="group relative flex-1"
                      title={`${bucket.bucket}–${Number(bucket.bucket) + 5} K · ${bucket.count} dishes`}
                    >
                      <div
                        className={cn(
                          'w-full rounded-t-[1px]',
                          Number(bucket.bucket) >= 333 ? 'bg-red-400/60' : 'bg-primary/40',
                        )}
                        style={{ height: `${Math.max(2, (bucket.count / histogramMax) * 96)}px` }}
                      />
                    </div>
                  ))}
                </div>
                <div className="mt-1 flex justify-between">
                  <span className="label-tech">275 K</span>
                  <span className="label-tech">355 K</span>
                </div>
                <div className="mt-2 flex flex-wrap gap-1">
                  {faults.length === 0 ? (
                    <span className="label-tech text-emerald-300/80">no faults reported</span>
                  ) : (
                    faults.map(([code, count]) => (
                      <Badge key={code} tone="bad">
                        {code} × {count}
                      </Badge>
                    ))
                  )}
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Scan activity</CardTitle>
                <span className="label-tech">{snapshot.observedTargets.length} targets</span>
              </CardHeader>
              <CardContent className="p-0">
                <ul className="max-h-52 divide-y divide-border/50 overflow-auto">
                  {snapshot.recentScans.length === 0 ? (
                    <li className="px-3 py-6 text-center text-[11px] text-muted-foreground">
                      No scan has run yet. Set a target and start a scan from the control panel.
                    </li>
                  ) : (
                    snapshot.recentScans.map((scan, index) => (
                      <li key={`${scan.scanId}-${scan.event}-${index}`} className="flex items-baseline gap-2 px-3 py-1.5">
                        <span className="font-mono text-[10px] text-muted-foreground/70">{formatAge(scan.ts)}</span>
                        <Badge tone={scan.event === 'failed' ? 'bad' : scan.event === 'completed' ? 'good' : 'neutral'}>
                          {scan.event}
                        </Badge>
                        <span className="font-mono text-[11px]">{scan.scanId}</span>
                        <span className="truncate text-[11px] text-muted-foreground">
                          {scan.target ?? scan.subarray}
                          {scan.reason ? ` · ${scan.reason}` : ''}
                        </span>
                      </li>
                    ))
                  )}
                </ul>
              </CardContent>
            </Card>
          </div>
        </div>

        <div className="space-y-3">
          <Card>
            <CardHeader>
              <CardTitle>Sub-arrays</CardTitle>
              <span className="label-tech">{snapshot.subarrays.length}</span>
            </CardHeader>
            <CardContent className="space-y-2">
              {snapshot.subarrays.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">No sub-array state received yet.</p>
              ) : (
                snapshot.subarrays.map((candidate) => <SubarrayCard key={candidate.id} subarray={candidate} />)
              )}
            </CardContent>
          </Card>

          {dish ? <DishDetail dish={dish} /> : null}

          <RtaControls
            subarray={subarray}
            dish={dish}
            targets={targets}
            subarrayIds={snapshot.subarrays.map((candidate) => candidate.id)}
          />
        </div>
      </div>
    </div>
  );
}
