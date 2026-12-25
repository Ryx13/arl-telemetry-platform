import type { OpgSnapshot, ServiceDescriptor } from '@arl/shared';
import { MetricTile, Stat } from '@/components/MetricTile';
import { ServiceHeader } from '@/components/ServiceHeader';
import { TrendCard } from '@/components/TrendCard';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { formatAge, formatInt, formatNumber } from '@/lib/format';
import { useConsole } from '@/lib/store';
import { cn } from '@/lib/utils';
import { RawServiceView } from '../RawServiceView';
import { ControlConsole, type ControlAction } from '../controls/ControlConsole';

/** A horizontal fill used for state of charge and fuel level. */
function LevelBar({ pct, tone, marker }: { pct: number | null; tone: string; marker?: number | null }) {
  const value = pct === null ? 0 : Math.min(100, Math.max(0, pct));
  return (
    <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted/60">
      <div className={cn('h-full transition-[width] duration-500', tone)} style={{ width: `${value}%` }} />
      {marker !== null && marker !== undefined ? (
        <div className="absolute inset-y-0 w-px bg-foreground/60" style={{ left: `${Math.min(100, marker)}%` }} title={`reserve ${marker}%`} />
      ) : null}
    </div>
  );
}

/** One source of power: what it is doing and how healthy it is. */
function SourceCard({
  title,
  badge,
  badgeTone,
  children,
}: {
  title: string;
  badge: string;
  badgeTone: 'good' | 'warn' | 'bad' | 'neutral';
  children: React.ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <Badge tone={badgeTone}>{badge}</Badge>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

export function OpgView({ service }: { service: ServiceDescriptor }) {
  const state = useConsole();
  const snapshot = state.snapshots.opg as OpgSnapshot | undefined;

  if (!snapshot || (snapshot.totalLoadW === null && snapshot.stalenessS === null)) {
    return <RawServiceView service={service} />;
  }

  const actions: ControlAction[] = [
    {
      control: 'generation_priority',
      label: 'generation priority',
      entity: 'global',
      kind: 'select',
      current: snapshot.generationPriority,
      options: [
        { value: 'solar_first', label: 'solar first' },
        { value: 'battery_first', label: 'battery first' },
        { value: 'diesel_first', label: 'diesel first' },
      ],
      hint: 'Applies from the next minute.',
    },
    { control: 'battery_reserve', label: 'battery reserve', entity: 'batteries', kind: 'number', current: snapshot.batteries.reservePct ?? 20, min: 10, max: 80, step: 1, unit: '%' },
    { control: 'load_shed', label: 'load shedding', entity: 'global', kind: 'toggle', current: snapshot.loadShed },
    { control: 'enable_solar_array', label: 'solar array', entity: 'solar', kind: 'toggle', current: snapshot.solar.enabled },
    { control: 'start_generator', label: 'start generators', entity: 'diesel', kind: 'button', disabled: snapshot.diesel.status === 'running' || snapshot.diesel.status === 'starting' },
    { control: 'stop_generator', label: 'stop generators', entity: 'diesel', kind: 'button', disabled: snapshot.diesel.status !== 'running' },
  ];

  const generationKw = snapshot.totalGenerationW === null ? null : snapshot.totalGenerationW / 1000;
  const loadKw = snapshot.totalLoadW === null ? null : snapshot.totalLoadW / 1000;
  const widest = Math.max(1, generationKw ?? 0, loadKw ?? 0);

  const solarTone = snapshot.solar.inverterStatus === 'fault' ? 'bad' : snapshot.solar.enabled ? 'good' : 'neutral';
  const batteryTone =
    snapshot.batteries.socPct !== null && snapshot.batteries.socPct < (snapshot.batteries.reservePct ?? 20)
      ? 'bad'
      : snapshot.batteries.socPct !== null && snapshot.batteries.socPct < 50
        ? 'warn'
        : 'good';
  const dieselTone = snapshot.diesel.status === 'fault' ? 'bad' : snapshot.diesel.status === 'running' ? 'warn' : 'neutral';

  return (
    <div className="space-y-3">
      <ServiceHeader
        service={service}
        online={snapshot.online}
        activeAlerts={state.alertSummary?.byService[service.id] ?? snapshot.activeAlerts}
        lastSampleTs={snapshot.lastSampleTs}
        stalenessS={snapshot.stalenessS}
      >
        <Badge tone={snapshot.supplyMode === 'diesel' ? 'warn' : 'neutral'}>supply · {snapshot.supplyMode}</Badge>
        {snapshot.loadShed ? <Badge tone="warn">load shed</Badge> : null}
      </ServiceHeader>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-8">
        {snapshot.metrics.map((metric) => (
          <MetricTile key={metric.key} metric={metric} />
        ))}
      </div>

      {/* Generation against load: the gap is the plant's story, and a single
          pair of numbers cannot show it closing or opening. Reserves sit
          beside it because a plant with no fuel has no second chance. */}
      <div className="grid gap-3 xl:grid-cols-2">
        <TrendCard
          service="opg"
          title="Plant · generation against load"
          stream="power"
          minutes={60}
          series={[
            { label: 'generation', field: 'total_generation_w', color: '#a78bfa' },
            { label: 'load', field: 'total_load_w', color: '#f0abfc', dashed: true },
          ]}
        />
        <TrendCard
          service="opg"
          title="Reserves · battery SoC against diesel"
          stream="power"
          minutes={60}
          series={[
            { label: 'battery SoC', field: 'state_of_charge_pct', entity: 'batteries', color: '#a78bfa' },
            { label: 'diesel', field: 'fuel_level_pct', entity: 'diesel', color: '#fb923c', dashed: true },
          ]}
        />
      </div>

      <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,360px)]">
        <div className="space-y-3">
          <Card>
            <CardHeader>
              <CardTitle>Energy balance</CardTitle>
              <span className="label-tech">
                coverage {snapshot.balance.loadCoveragePct === null ? '--' : `${formatNumber(snapshot.balance.loadCoveragePct, 0)}%`}
              </span>
            </CardHeader>
            <CardContent className="space-y-2.5">
              <div>
                <div className="mb-1 flex items-baseline justify-between">
                  <span className="label-tech">generation</span>
                  <span className="font-mono text-[11px] tabular-nums">{generationKw === null ? '--' : `${formatNumber(generationKw, 0)} kW`}</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted/50">
                  <div className="h-full bg-emerald-400/70 transition-[width] duration-500" style={{ width: `${((generationKw ?? 0) / widest) * 100}%` }} />
                </div>
              </div>
              <div>
                <div className="mb-1 flex items-baseline justify-between">
                  <span className="label-tech">load</span>
                  <span className="font-mono text-[11px] tabular-nums">{loadKw === null ? '--' : `${formatNumber(loadKw, 0)} kW`}</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted/50">
                  <div className="h-full bg-primary/70 transition-[width] duration-500" style={{ width: `${((loadKw ?? 0) / widest) * 100}%` }} />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-x-4 pt-1 sm:grid-cols-4">
                <Stat label="unserved" value={`${formatInt(snapshot.balance.unservedW)} W`} tone={snapshot.balance.unservedW > 0 ? 'text-red-300' : undefined} />
                <Stat label="renewable share" value={snapshot.balance.renewableSharePct === null ? '--' : `${formatNumber(snapshot.balance.renewableSharePct, 0)} %`} />
                <Stat label="battery flow" value={snapshot.balance.batteryFlow} />
                <Stat label="priority" value={snapshot.generationPriority.replace('_', ' ')} />
              </div>
            </CardContent>
          </Card>

          <div className="grid gap-3 lg:grid-cols-3">
            <SourceCard title="Solar array" badge={snapshot.solar.inverterStatus} badgeTone={solarTone}>
              <Stat label="output" value={snapshot.solar.outputW === null ? '--' : `${formatNumber(snapshot.solar.outputW / 1000, 0)} kW`} />
              <Stat label="irradiance" value={snapshot.solar.irradianceWm2 === null ? '--' : `${formatInt(snapshot.solar.irradianceWm2)} W/m²`} />
              <Stat label="expected" value={snapshot.solar.expectedW === null ? '--' : `${formatNumber(snapshot.solar.expectedW / 1000, 0)} kW`} />
              <Stat
                label="performance"
                value={snapshot.solar.performanceRatio === null ? '--' : `${formatNumber(snapshot.solar.performanceRatio * 100, 0)} %`}
                tone={snapshot.solar.performanceRatio !== null && snapshot.solar.performanceRatio < 0.6 ? 'text-amber-300' : undefined}
              />
              <Stat label="panel temp" value={snapshot.solar.panelTemperatureK === null ? '--' : `${formatNumber(snapshot.solar.panelTemperatureK, 1)} K`} />
              <div className="pt-1.5">
                <Badge tone={snapshot.solar.enabled ? 'good' : 'neutral'}>{snapshot.solar.enabled ? 'enabled' : 'disabled'}</Badge>
              </div>
            </SourceCard>

            <SourceCard title="Battery bank" badge={snapshot.batteries.socPct === null ? '--' : `${formatNumber(snapshot.batteries.socPct, 0)}%`} badgeTone={batteryTone}>
              <div className="pb-2">
                <LevelBar
                  pct={snapshot.batteries.socPct}
                  tone={batteryTone === 'bad' ? 'bg-red-400/80' : batteryTone === 'warn' ? 'bg-amber-400/80' : 'bg-emerald-400/70'}
                  marker={snapshot.batteries.reservePct}
                />
              </div>
              <Stat label="power" value={snapshot.batteries.powerW === null ? '--' : `${formatNumber(snapshot.batteries.powerW / 1000, 0)} kW`} />
              <Stat label="flow" value={snapshot.balance.batteryFlow} />
              <Stat label="reserve" value={snapshot.batteries.reservePct === null ? '--' : `${formatNumber(snapshot.batteries.reservePct, 0)} %`} />
              <Stat label="autonomy" value={snapshot.batteries.autonomyHours === null ? '--' : `${formatNumber(snapshot.batteries.autonomyHours, 1)} h`} />
              <Stat label="health" value={snapshot.batteries.healthPct === null ? '--' : `${formatNumber(snapshot.batteries.healthPct, 1)} %`} />
              <Stat label="temperature" value={snapshot.batteries.temperatureK === null ? '--' : `${formatNumber(snapshot.batteries.temperatureK, 1)} K`} />
            </SourceCard>

            <SourceCard title="Diesel" badge={snapshot.diesel.status} badgeTone={dieselTone}>
              <div className="pb-2">
                <LevelBar
                  pct={snapshot.diesel.fuelPct}
                  tone={snapshot.diesel.fuelPct !== null && snapshot.diesel.fuelPct < 10 ? 'bg-red-400/80' : 'bg-amber-400/70'}
                />
              </div>
              <Stat label="fuel" value={snapshot.diesel.fuelPct === null ? '--' : `${formatNumber(snapshot.diesel.fuelPct, 1)} %`} />
              <Stat label="litres" value={snapshot.diesel.fuelLitres === null ? '--' : `${formatInt(snapshot.diesel.fuelLitres)} L`} />
              <Stat label="output" value={snapshot.diesel.outputW === null ? '--' : `${formatNumber(snapshot.diesel.outputW / 1000, 0)} kW`} />
              <Stat label="runtime" value={snapshot.diesel.runtimeH === null ? '--' : `${formatNumber(snapshot.diesel.runtimeH, 1)} h`} />
              <Stat label="to empty" value={snapshot.diesel.hoursToEmpty === null ? '--' : `${formatNumber(snapshot.diesel.hoursToEmpty, 1)} h`} />
            </SourceCard>
          </div>

          <Card>
            <CardHeader>
              <CardTitle>Fuel deliveries</CardTitle>
              <span className="label-tech">{snapshot.refuels.length} recorded</span>
            </CardHeader>
            <CardContent className="p-0">
              <ul className="max-h-40 divide-y divide-border/50 overflow-auto">
                {snapshot.refuels.length === 0 ? (
                  <li className="px-3 py-6 text-center text-[11px] text-muted-foreground">
                    No deliveries since this platform started.
                  </li>
                ) : (
                  snapshot.refuels.map((refuel) => (
                    <li key={refuel.ts} className="flex items-baseline gap-2 px-3 py-1.5 text-[11px]">
                      <span className="w-9 font-mono text-[10px] text-muted-foreground/70">{formatAge(refuel.ts)}</span>
                      <span className="font-mono tabular-nums">{formatInt(refuel.litres)} L</span>
                      <span className="ml-auto font-mono text-muted-foreground">
                        {refuel.fuelLevelPct === null ? '' : `${formatNumber(refuel.fuelLevelPct, 1)} % after`}
                      </span>
                    </li>
                  ))
                )}
              </ul>
            </CardContent>
          </Card>
        </div>

        <div className="space-y-3">
          <ControlConsole
            service="opg"
            actions={actions}
            notice={
              snapshot.diesel.status === 'running'
                ? 'generators running: stopping them starts a 60 s cool-down.'
                : snapshot.diesel.fuelPct !== null && snapshot.diesel.fuelPct < 2
                  ? 'fuel below 2%: the generators will not start.'
                  : null
            }
          />

          <Card>
            <CardHeader>
              <CardTitle>Alerts</CardTitle>
              <span className="label-tech">{snapshot.activeAlerts} active</span>
            </CardHeader>
            <CardContent className="p-0">
              <ul className="max-h-56 divide-y divide-border/50 overflow-auto">
                {snapshot.recentEvents.length === 0 ? (
                  <li className="px-3 py-6 text-center text-[11px] text-muted-foreground">No alerts raised by the plant.</li>
                ) : (
                  snapshot.recentEvents.map((event) => (
                    <li key={`${event.ts}-${event.summary}`} className="flex items-baseline gap-2 px-3 py-1.5">
                      <span className="w-9 shrink-0 font-mono text-[10px] text-muted-foreground/70">{formatAge(event.ts)}</span>
                      <span className="truncate text-[11px] text-foreground/85">{event.summary}</span>
                    </li>
                  ))
                )}
              </ul>
            </CardContent>
          </Card>

          <p className="px-1 text-[10px] leading-relaxed text-muted-foreground/80">
            Autonomy is the useful energy left above the reserve floor at the current load. Solar performance is the
            delivered output against what the measured irradiance would allow for a {formatInt(1200)} kWp array.
          </p>
        </div>
      </div>
    </div>
  );
}
