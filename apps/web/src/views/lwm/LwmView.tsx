import type { LwmSiteView, LwmSnapshot, ServiceDescriptor } from '@arl/shared';
import { MetricTile, Stat } from '@/components/MetricTile';
import { ServiceHeader } from '@/components/ServiceHeader';
import { TrendCard } from '@/components/TrendCard';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { formatAge, formatDateTime, formatInt, formatNumber } from '@/lib/format';
import { useConsole } from '@/lib/store';
import { cn } from '@/lib/utils';
import { RawServiceView } from '../RawServiceView';
import { ControlConsole, type ControlAction } from '../controls/ControlConsole';

/** Temperature mapped onto the console's own two-tone scale, cool to hot. */
function temperatureColour(kelvin: number | null): string {
  if (kelvin === null) return 'rgb(148 163 184)';
  const t = Math.min(1, Math.max(0, (kelvin - 270) / 40));
  const hue = 200 - t * 200;
  return `hsl(${hue} 80% 60%)`;
}

/**
 * Station field.
 *
 * The five sites are spread over about 6 km by 4 km, so the map is drawn from
 * their own topology coordinates rather than a basemap: position first, colour
 * for temperature, size for the gust each site is reporting.
 */
function StationMap({ snapshot }: { snapshot: LwmSnapshot }) {
  const { bounds } = snapshot.map;
  const spanLat = Math.max(1e-6, bounds.maxLat - bounds.minLat);
  const spanLon = Math.max(1e-6, bounds.maxLon - bounds.minLon);

  return (
    <div className="grid-backdrop relative h-56 overflow-hidden rounded-sm border border-border/70 bg-black/40">
      <div className="corner-ticks absolute inset-0" />
      {snapshot.map.nodes.map((node) => {
        const site = snapshot.sites.find((candidate) => candidate.id === node.id);
        const left = ((node.lon - bounds.minLon) / spanLon) * 100;
        const top = (1 - (node.lat - bounds.minLat) / spanLat) * 100;
        const gust = site?.windGustMs ?? 0;
        const size = 10 + Math.min(14, gust);
        return (
          <div
            key={node.id}
            className="absolute -translate-x-1/2 -translate-y-1/2"
            style={{ left: `${left}%`, top: `${top}%` }}
            title={`${node.id} · ${site?.temperatureK === null ? '--' : `${formatNumber(site?.temperatureK ?? null, 1)} K`} · gust ${formatNumber(site?.windGustMs ?? null, 1)} m/s`}
          >
            <span
              className={cn('block rounded-full border', site?.stale ? 'border-red-300/70' : 'border-white/40')}
              style={{
                width: size,
                height: size,
                backgroundColor: temperatureColour(site?.temperatureK ?? null),
                boxShadow: site?.stale ? '0 0 0 3px rgb(248 113 113 / 0.18)' : undefined,
              }}
            />
            <span className="absolute left-1/2 top-full mt-1 -translate-x-1/2 whitespace-nowrap font-mono text-[9px] text-muted-foreground">
              {node.id}
            </span>
            {site ? (
              <span className="absolute bottom-full left-1/2 mb-1 -translate-x-1/2 whitespace-nowrap font-mono text-[9px] text-foreground/80">
                {site.pressureHpa === null ? '--' : formatNumber(site.pressureHpa, 1)} hPa
              </span>
            ) : null}
          </div>
        );
      })}
      <span className="absolute bottom-1 left-2 font-mono text-[9px] text-muted-foreground/70">
        N ↑ · {(spanLat * 111).toFixed(1)} km tall · {(spanLon * 111 * Math.cos((bounds.minLat * Math.PI) / 180)).toFixed(1)} km wide
      </span>
    </div>
  );
}

function SiteRow({ site }: { site: LwmSiteView }) {
  const tone = !site.enabled ? 'neutral' : site.stale ? 'bad' : 'good';
  return (
    <tr className="border-b border-border/40 last:border-0">
      <td className="py-1 pr-2 font-mono text-[11px]">{site.id}</td>
      <td className="py-1 pr-2">
        <Badge tone={tone}>{!site.enabled ? 'disabled' : site.stale ? 'stale' : 'live'}</Badge>
      </td>
      <td className="py-1 pr-2 text-right font-mono text-[11px] tabular-nums">
        {site.temperatureK === null ? '--' : formatNumber(site.temperatureK, 1)}
      </td>
      <td className="py-1 pr-2 text-right font-mono text-[11px] tabular-nums">
        {site.humidityPct === null ? '--' : formatNumber(site.humidityPct, 0)}
      </td>
      <td className="py-1 pr-2 text-right font-mono text-[11px] tabular-nums">
        {site.windSpeedMs === null ? '--' : formatNumber(site.windSpeedMs, 1)}
      </td>
      <td
        className={cn(
          'py-1 pr-2 text-right font-mono text-[11px] tabular-nums',
          site.windGustMs !== null && site.windGustMs >= 15 ? 'text-amber-300' : '',
        )}
      >
        {site.windGustMs === null ? '--' : formatNumber(site.windGustMs, 1)}
      </td>
      <td className="py-1 pr-2 text-right font-mono text-[11px] tabular-nums">
        {site.rainfallMm === null ? '--' : formatNumber(site.rainfallMm, 1)}
      </td>
      <td
        className={cn(
          'py-1 pr-2 text-right font-mono text-[11px] tabular-nums',
          site.batteryV !== null && site.batteryV < 11.5 ? 'text-red-300' : '',
        )}
      >
        {site.batteryV === null ? '--' : formatNumber(site.batteryV, 2)}
      </td>
      <td className="py-1 text-right font-mono text-[11px] tabular-nums">{formatAge(site.lastSeenTs)}</td>
    </tr>
  );
}

export function LwmView({ service }: { service: ServiceDescriptor }) {
  const state = useConsole();
  const snapshot = state.snapshots.lwm as LwmSnapshot | undefined;

  if (!snapshot || (snapshot.sites.length === 0 && snapshot.stalenessS === null)) {
    return <RawServiceView service={service} />;
  }

  const actions: ControlAction[] = [
    ...snapshot.sites.map((site) => ({
      control: 'enable_site',
      label: `site ${site.id.replace('lwm-', '')}`,
      entity: site.id,
      kind: 'toggle' as const,
      current: site.enabled,
      hint: 'A disabled site publishes nothing and does not count as offline.',
    })),
    // Every station carries these two, so they are built per station: a
    // researcher tunes the site that is misbehaving, not a fixed one.
    ...snapshot.sites.map((site) => ({
      control: 'sample_interval',
      label: `interval ${site.id.replace('lwm-', '')}`,
      entity: site.id,
      kind: 'number' as const,
      current: site.sampleIntervalS ?? 60,
      min: 10,
      max: 3600,
      step: 10,
      unit: 's',
      hint: '10 to 3600 s, in steps of 10; shorter intervals drain the battery faster.',
    })),
    ...snapshot.sites.map((site) => ({
      control: 'request_recalibration',
      label: `recalibrate ${site.id.replace('lwm-', '')}`,
      entity: site.id,
      kind: 'button' as const,
      hint: 'Refused above the High Wind warning gust or while the site is backfilling.',
    })),
    { control: 'service_anemometer', label: 'service anemometer', entity: 'lwm-3', kind: 'button' },
    { control: 'clean_reference_cell', label: 'clean reference cell', entity: 'lwm-4', kind: 'button' },
    { control: 'refill_pan', label: 'refill pan', entity: 'lwm-5', kind: 'button' },
  ];

  const strikes = snapshot.lightning.slice(0, 6);
  const closest = snapshot.nearestStrikeKm;

  return (
    <div className="space-y-3">
      <ServiceHeader
        service={service}
        online={snapshot.online}
        activeAlerts={state.alertSummary?.byService[service.id] ?? snapshot.activeAlerts}
        lastSampleTs={snapshot.lastSampleTs}
        stalenessS={snapshot.stalenessS}
      >
        <Badge tone="neutral">{snapshot.sites.length} sites</Badge>
        {closest !== null && closest <= 10 ? <Badge tone="warn">lightning {formatNumber(closest, 0)} km</Badge> : null}
      </ServiceHeader>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-7">
        {snapshot.metrics.map((metric) => (
          <MetricTile key={metric.key} metric={metric} />
        ))}
      </div>

      {/* Wind is the number that raises LWM's own alert limits, so its history
          sits directly under the tiles: a gust spike is a shape, not a value.
          The second chart puts the five stations on one axis, which is the
          only way to see whether a reading is local or regional. */}
      <div className="grid gap-3 xl:grid-cols-2">
        <TrendCard
          service="lwm"
          title="Wind · lwm-1"
          stream="weather"
          minutes={60}
          series={[
            { label: 'speed', field: 'wind_speed_ms', entity: 'lwm-1', color: '#a78bfa' },
            { label: 'gust', field: 'wind_gust_ms', entity: 'lwm-1', color: '#f0abfc', dashed: true },
          ]}
        />
        <TrendCard
          service="lwm"
          title="Stations compared · temperature"
          stream="weather"
          minutes={60}
          series={[
            { label: 'lwm-1', field: 'temperature_k', entity: 'lwm-1', color: '#a78bfa' },
            { label: 'lwm-2', field: 'temperature_k', entity: 'lwm-2', color: '#c4b5fd' },
            { label: 'lwm-3', field: 'temperature_k', entity: 'lwm-3', color: '#f0abfc' },
            { label: 'lwm-4', field: 'temperature_k', entity: 'lwm-4', color: '#fb923c' },
            { label: 'lwm-5', field: 'temperature_k', entity: 'lwm-5', color: '#34d399' },
          ]}
        />
      </div>

      <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,360px)]">
        <div className="space-y-3">
          <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,280px)]">
            <Card>
              <CardHeader>
                <CardTitle>Station field</CardTitle>
                <span className="label-tech">pressure · temperature colour</span>
              </CardHeader>
              <CardContent>
                <StationMap snapshot={snapshot} />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Regional</CardTitle>
                <span className="label-tech">{snapshot.activeSites} active</span>
              </CardHeader>
              <CardContent>
                <Stat label="temperature mean" value={snapshot.regional.temperatureMeanK === null ? '--' : `${formatNumber(snapshot.regional.temperatureMeanK, 1)} K`} />
                <Stat label="pressure mean" value={snapshot.regional.pressureMeanHpa === null ? '--' : `${formatNumber(snapshot.regional.pressureMeanHpa, 1)} hPa`} />
                <Stat label="pressure spread" value={snapshot.regional.pressureSpreadHpa === null ? '--' : `${formatNumber(snapshot.regional.pressureSpreadHpa, 2)} hPa`} />
                <Stat label="wind mean" value={snapshot.regional.windMeanMs === null ? '--' : `${formatNumber(snapshot.regional.windMeanMs, 1)} m/s`} />
                <Stat label="gust max" value={snapshot.regional.gustMaxMs === null ? '--' : `${formatNumber(snapshot.regional.gustMaxMs, 1)} m/s`} />
                <Stat label="rain last hour" value={`${formatNumber(snapshot.regional.rainLastHourMm, 1)} mm`} />
                <Stat label="coldest" value={snapshot.regional.coldestSite ?? '--'} />
                <Stat label="warmest" value={snapshot.regional.warmestSite ?? '--'} />
                <Stat label="wettest" value={snapshot.regional.wettestSite ?? '--'} />
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <CardTitle>Stations</CardTitle>
              <span className="label-tech">K · % · m/s · m/s · mm · V</span>
            </CardHeader>
            <CardContent className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-border/60">
                    {['site', 'state', 'temp', 'rh', 'wind', 'gust', 'rain', 'batt', 'seen'].map((heading) => (
                      <th key={heading} className="label-tech pb-1 pr-2 text-right first:text-left">
                        {heading}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {snapshot.sites.map((site) => (
                    <SiteRow key={site.id} site={site} />
                  ))}
                </tbody>
              </table>
            </CardContent>
          </Card>

          <div className="grid gap-3 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>Instrument stations</CardTitle>
                <span className="label-tech">lwm-4 · lwm-5</span>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-2 gap-x-4">
                  <div>
                    <p className="label-tech mb-1">soiling · lwm-4</p>
                    <Stat label="ratio" value={snapshot.soiling?.ratio === null || snapshot.soiling === null ? '--' : formatNumber(snapshot.soiling.ratio, 3)} />
                    <Stat label="loss" value={snapshot.soiling?.lossPct === null || snapshot.soiling === null ? '--' : `${formatNumber(snapshot.soiling.lossPct, 1)} %`} />
                    <Stat label="clean ref" value={snapshot.soiling?.cleanReference === null || snapshot.soiling === null ? '--' : `${formatNumber(snapshot.soiling.cleanReference, 0)} W/m²`} />
                    <Stat label="cleaned" value={formatAge(snapshot.soiling?.lastCleaningTs ?? null)} />
                  </div>
                  <div>
                    <p className="label-tech mb-1">pan · lwm-5</p>
                    <Stat label="level" value={snapshot.pan?.levelMm === null || snapshot.pan === null ? '--' : `${formatNumber(snapshot.pan.levelMm, 1)} mm`} />
                    <Stat label="evaporation" value={snapshot.pan?.evaporationMm === null || snapshot.pan === null ? '--' : `${formatNumber(snapshot.pan.evaporationMm, 2)} mm`} />
                    <Stat label="to top-up level" value={snapshot.pan?.daysToEmpty === null || snapshot.pan === null ? '--' : `${formatNumber(snapshot.pan.daysToEmpty, 1)} d`} />
                    <Stat label="refilled" value={formatAge(snapshot.pan?.lastRefillTs ?? null)} />
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Lightning</CardTitle>
                <span className="label-tech">
                  {snapshot.strikesLastMin} in the last minute
                </span>
              </CardHeader>
              <CardContent className="space-y-1.5">
                <Stat label="nearest strike" value={closest === null ? 'none' : `${formatNumber(closest, 1)} km`} />
                <ul className="max-h-32 divide-y divide-border/40 overflow-auto">
                  {strikes.length === 0 ? (
                    <li className="py-2 text-[11px] text-muted-foreground">No strikes detected.</li>
                  ) : (
                    strikes.map((strike) => (
                      <li key={strike.ts} className="flex items-baseline gap-2 py-1 text-[11px]">
                        <span className="w-9 font-mono text-[10px] text-muted-foreground/70">{formatAge(strike.ts)}</span>
                        <span className="font-mono tabular-nums">{formatNumber(strike.distanceKm, 1)} km</span>
                        <span className="font-mono text-muted-foreground">
                          {formatNumber((strike.bearingRad * 180) / Math.PI, 0)}°
                        </span>
                        <span className="ml-auto truncate text-muted-foreground">{strike.detectedBy.join(' · ')}</span>
                      </li>
                    ))
                  )}
                </ul>
              </CardContent>
            </Card>
          </div>
        </div>

        <div className="space-y-3">
          <ControlConsole
            service="lwm"
            actions={actions}
            notice={
              closest !== null && closest <= 10
                ? 'lightning within 10 km: technician visits are refused until it clears.'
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
                  <li className="px-3 py-6 text-center text-[11px] text-muted-foreground">
                    No alerts raised by the weather network.
                  </li>
                ) : (
                  snapshot.recentEvents.map((event) => (
                    <li key={`${event.ts}-${event.summary}`} className="flex items-baseline gap-2 px-3 py-1.5">
                      <span className="w-9 shrink-0 font-mono text-[10px] text-muted-foreground/70">
                        {formatAge(event.ts)}
                      </span>
                      <span className="truncate text-[11px] text-foreground/85">{event.summary}</span>
                    </li>
                  ))
                )}
              </ul>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Calibration rota</CardTitle>
              <span className="label-tech">every 21 – 35 days</span>
            </CardHeader>
            <CardContent>
              {snapshot.sites.map((site) => (
                <Stat key={site.id} label={site.id} value={site.lastCalibrationTs === null ? 'never' : formatDateTime(site.lastCalibrationTs)} />
              ))}
            </CardContent>
          </Card>

          <p className="px-1 text-[10px] leading-relaxed text-muted-foreground/80">
            Backfilled samples ({formatInt(snapshot.sites.filter((site) => site.backfill).length)} sites replaying now) keep
            their original timestamps and are never used to judge alerts.
          </p>
        </div>
      </div>
    </div>
  );
}
