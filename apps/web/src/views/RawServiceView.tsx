import { useEffect } from 'react';
import type { FieldSpec, RawStreamView, ServiceDescriptor } from '@arl/shared';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { consoleStore, useConsole } from '@/lib/store';
import { formatAge, formatValue } from '@/lib/format';

const ROW_LIMIT = 40;

function streamColumns(stream: RawStreamView): FieldSpec[] {
  if (stream.fields.length > 0) return stream.fields;
  const sample = stream.rows[0]?.values ?? {};
  return Object.keys(sample).map((key) => ({ key, type: 'string' as const }));
}

function StreamTable({ stream }: { stream: RawStreamView }) {
  const columns = streamColumns(stream);
  const rows = stream.rows.slice(0, ROW_LIMIT);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          {stream.stream}
          <span className="text-muted-foreground/50 normal-case tracking-normal">
            {stream.periodS ? `every ${stream.periodS}s` : 'event driven'}
          </span>
        </CardTitle>
        <Badge tone="neutral">{stream.rows.length} entities</Badge>
      </CardHeader>
      <CardContent className="p-0">
        <div className="max-h-72 overflow-auto">
          <table className="w-full border-collapse text-xs">
            <thead className="sticky top-0 z-10 bg-panel">
              <tr className="text-left text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
                <th className="px-3 py-1.5 font-medium">entity</th>
                {columns.map((column) => (
                  <th key={column.key} className="whitespace-nowrap px-3 py-1.5 font-medium">
                    {column.key}
                    {column.unit ? (
                      <span className="ml-1 normal-case tracking-normal text-muted-foreground/50">({column.unit})</span>
                    ) : null}
                  </th>
                ))}
                <th className="px-3 py-1.5 font-medium">age</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={`${row.entity}-${row.ts}`} className="border-t border-border/60 hover:bg-accent/40">
                  <td className="whitespace-nowrap px-3 py-1 font-mono text-[11px] text-foreground/90">{row.entity}</td>
                  {columns.map((column) => (
                    <td key={column.key} className="whitespace-nowrap px-3 py-1 font-mono tabular-nums">
                      {formatValue(row.values[column.key], column.unit)}
                    </td>
                  ))}
                  <td className="whitespace-nowrap px-3 py-1 text-muted-foreground">{formatAge(row.ts)}</td>
                </tr>
              ))}
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={columns.length + 2} className="px-3 py-6 text-center text-muted-foreground">
                    {stream.periodS
                      ? `No telemetry yet: this stream publishes every ${stream.periodS}s`
                      : 'No telemetry received yet'}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        {stream.rows.length > ROW_LIMIT ? (
          <p className="border-t border-border/60 px-3 py-1.5 text-[11px] text-muted-foreground">
            showing {ROW_LIMIT} of {stream.rows.length} entities
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

/**
 * Generic, topology-driven service view.
 *
 * The platform renders this for any service that publishes a `$topology`, even
 * before that service has a bespoke panel. It doubles as the "raw data" drawer
 * in the finished dashboard.
 */
export function RawServiceView({ service }: { service: ServiceDescriptor }) {
  const { raw } = useConsole();
  const feed = raw[service.id];
  // An empty feed object is not data: the HTTP bootstrap answers for a service
  // that has never published, so the panel must still explain itself.
  const hasData = Boolean(
    feed && (feed.topologyAvailable || feed.streams.length > 0 || feed.state.length > 0 || feed.events.length > 0),
  );

  useEffect(() => {
    // Both paths at once: HTTP paints the last known data on the first frame,
    // the socket subscription keeps it live from there.
    void consoleStore.loadRaw(service.id);
    consoleStore.subscribeRaw(service.id);
    return () => consoleStore.unsubscribeRaw(service.id);
  }, [service.id]);

  const stateItems = feed ? [...new Set(feed.state.map((entry) => entry.item))] : [];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-panel/60 px-4 py-2.5">
        <div className="mr-auto">
          <h2 className="text-sm font-semibold">{service.name}</h2>
          <p className="text-[11px] text-muted-foreground">{service.description}</p>
        </div>
        <Badge tone={feed?.topologyAvailable ? 'good' : 'warn'}>
          {feed?.topologyAvailable ? `topology v${feed.version ?? '?'}` : 'awaiting topology'}
        </Badge>
        <Badge tone="neutral">{feed?.streams.length ?? 0} streams</Badge>
        <span className="font-mono text-[11px] text-muted-foreground">
          {hasData && feed ? `updated ${formatAge(feed.ts)}` : 'no data'}
        </span>
      </div>

      {hasData ? null : (
        <Card>
          <CardHeader>
            <CardTitle>No data yet</CardTitle>
            <Badge tone="warn">idle</Badge>
          </CardHeader>
          <CardContent className="space-y-2 text-xs text-muted-foreground">
            <p>
              Nothing has ever arrived on <span className="font-mono text-foreground/80">arl/{service.id}/#</span>.
              The platform is subscribed and waiting; the panel fills in by itself as soon as the service publishes.
            </p>
            <p>
              Start it with{' '}
              <span className="rounded border border-border bg-background/60 px-1.5 py-0.5 font-mono text-foreground/80">
                npm run sim:{service.id}
              </span>{' '}
              in a second terminal. A retained <span className="font-mono text-foreground/80">$topology</span> is enough to
              make the shell render this service's streams.
            </p>
          </CardContent>
        </Card>
      )}

      {hasData ? feed?.streams.map((stream) => <StreamTable key={stream.stream} stream={stream} />) : null}

      {stateItems.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Retained state</CardTitle>
            <Badge tone="neutral">{stateItems.length} items</Badge>
          </CardHeader>
          <CardContent>
            <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
              {feed?.state.slice(0, 60).map((entry) => (
                <div
                  key={`${entry.entity}-${entry.item}`}
                  className="flex items-baseline justify-between gap-2 rounded border border-border/60 bg-background/40 px-2 py-1"
                >
                  <span className="truncate font-mono text-[11px] text-muted-foreground">
                    {entry.entity}/{entry.item}
                  </span>
                  <span className="font-mono text-xs tabular-nums">{formatValue(entry.value)}</span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : null}

      {hasData ? (
        <Card>
          <CardHeader>
            <CardTitle>Recent events</CardTitle>
            <Badge tone="neutral">{feed?.events.length ?? 0}</Badge>
          </CardHeader>
          <CardContent className="p-0">
            <ul className="max-h-56 divide-y divide-border/60 overflow-auto">
              {(feed?.events ?? []).slice(0, 30).map((event, index) => (
                <li key={`${event.ts}-${index}`} className="flex items-baseline gap-3 px-3 py-1.5 text-xs">
                  <span className="font-mono text-[11px] text-muted-foreground/70">{formatAge(event.ts)}</span>
                  <Badge tone="accent">{event.kind}</Badge>
                  <span className="font-mono text-[11px]">{event.entity}</span>
                  <span className="truncate text-muted-foreground">{JSON.stringify(event.payload).slice(0, 160)}</span>
                </li>
              ))}
              {(feed?.events.length ?? 0) === 0 ? (
                <li className="px-3 py-6 text-center text-muted-foreground">
                  Nothing yet: this service has not raised any events.
                </li>
              ) : null}
            </ul>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
