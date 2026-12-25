import { useEffect, useState } from 'react';
import { CloudSun, RadioTower, Siren, Zap } from 'lucide-react';
import { IMPLEMENTED_SERVICES, type ServiceDescriptor } from '@arl/shared';
import { Header } from '@/components/Header';
import { AlertAnnunciator } from '@/components/AlertAnnunciator';
import { HelpPanel } from '@/components/HelpPanel';
import { Notices } from '@/components/Notices';
import { ReplayBar } from '@/components/ReplayBar';
import { StatusBar } from '@/components/StatusBar';
import { RawServiceView } from '@/views/RawServiceView';
import { RtaView } from '@/views/rta/RtaView';
import { LwmView } from '@/views/lwm/LwmView';
import { OpgView } from '@/views/opg/OpgView';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { consoleStore, useConsole } from '@/lib/store';

/** One glyph per service, so a tab reads before it is read. */
const SERVICE_ICONS: Record<string, typeof RadioTower> = {
  rta: RadioTower,
  lwm: CloudSun,
  opg: Zap,
};

/** Fallback descriptors, used for the first paint before `platform:hello`. */
const FALLBACK: ServiceDescriptor[] = IMPLEMENTED_SERVICES.map((id) => ({
  id,
  name: id.toUpperCase(),
  shortName: id.toUpperCase(),
  description: '',
  topicRoot: `arl/${id}`,
  accent: '#38bdf8',
}));

export default function App() {
  const state = useConsole();
  const [tab, setTab] = useState<string>(IMPLEMENTED_SERVICES[0]);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);

  useEffect(() => {
    consoleStore.connect();
    return () => consoleStore.disconnect();
  }, []);

  useEffect(() => {
    if (state.focusRequest) setTab(state.focusRequest.service);
  }, [state.focusRequest]);

  const services = state.services.length > 0 ? state.services : FALLBACK;

  // Tab numbers are the operator's fastest way through the console: 1-3 pick a
  // service and `a` opens the annunciator, without touching the mouse.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const index = Number(event.key);
      if (Number.isInteger(index) && index >= 1 && index <= services.length) {
        consoleStore.focusService(services[index - 1]!.id);
        return;
      }
      if (event.key === 'a' || event.key === 'A') setAlertsOpen(true);
      if (event.key === '?') setHelpOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [services]);

  // The badge counts conditions the services are reporting now. Everything
  // unresolved would include warnings a scan already cleared, and a four-digit
  // badge teaches the operator to ignore it.
  const activeAlerts = state.alertSummary
    ? state.alertSummary.raised
    : state.alerts.filter((alert) => alert.condition === 'raised' && alert.handling !== 'resolved').length;

  // A critical condition is the one thing that must not wait for the operator
  // to open the drawer: it gets a strip of its own, with the newest message.
  const criticals = state.alerts.filter(
    (alert) => alert.severity === 'critical' && alert.handling !== 'resolved',
  );
  const newestCritical = criticals[0] ?? null;

  return (
    <div className="flex h-full flex-col bg-background">
      <Header
        status={state.status}
        // Until the first ingestion sample arrives, assume the broker is up: a
        // red "Broker down" flash on every page load would teach the operator
        // to ignore the badge.
        brokerConnected={state.ingest === null ? true : state.ingest.connected}
        ingestRate={state.ingest?.messagesPerSecond ?? 0}
        alertCount={activeAlerts}
        criticalCount={state.alertSummary?.critical ?? 0}
        serverTime={state.serverTime}
        onAlerts={() => setAlertsOpen(true)}
        onHelp={() => setHelpOpen(true)}
      />

      <AlertAnnunciator open={alertsOpen} onClose={() => setAlertsOpen(false)} />
      <HelpPanel open={helpOpen} onClose={() => setHelpOpen(false)} />

      {newestCritical && !alertsOpen ? (
        <button
          type="button"
          onClick={() => setAlertsOpen(true)}
          className="flex w-full items-center justify-between gap-3 border-b border-red-500/40 bg-red-500/10 px-4 py-1.5 text-left transition-colors hover:bg-red-500/15"
          title="Open the alert annunciator"
        >
          <span className="flex min-w-0 items-center gap-2 font-mono text-[11px] text-red-200">
            <Siren className="h-3.5 w-3.5 shrink-0 text-red-400" aria-hidden />
            <span className="shrink-0 uppercase tracking-[0.1em]">
              {criticals.length} critical{criticals.length === 1 ? '' : 's'}
            </span>
            <span className="truncate normal-case tracking-normal text-red-100/80">
              {newestCritical.service} {newestCritical.entity} · {newestCritical.message}
            </span>
          </span>
          <span className="shrink-0 font-mono text-[10px] uppercase tracking-[0.12em] text-red-300">
            acknowledge →
          </span>
        </button>
      ) : null}

      <ReplayBar />

      <main className="grid-backdrop flex-1 overflow-hidden px-4 pt-3">
        <Tabs value={tab} onValueChange={setTab} className="flex h-full flex-col">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3">
            <TabsList>
              {services.map((service) => {
                // The header counts raised conditions, so a tab counts the
                // same thing for its service; the snapshot's own figure counts
                // every open path, including cleared-but-unsigned warnings.
                const alerts =
                  state.alertSummary?.byServiceRaised[service.id] ??
                  state.snapshots[service.id]?.activeAlerts ??
                  0;
                return (
                  <TabsTrigger key={service.id} value={service.id}>
                    {(() => {
                      const Icon = SERVICE_ICONS[service.id] ?? RadioTower;
                      return <Icon className="h-3.5 w-3.5" style={{ color: service.accent }} aria-hidden />;
                    })()}
                    {service.shortName}
                    {alerts > 0 ? (
                      <span
                        className="rounded-full border border-amber-500/40 bg-amber-500/10 px-1.5 font-mono text-[9px] leading-4 text-amber-300"
                        title={`${alerts} active alerts`}
                      >
                        {alerts > 99 ? '99+' : alerts}
                      </span>
                    ) : null}
                  </TabsTrigger>
                );
              })}
            </TabsList>

            <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
              <span className="hidden font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground/60 lg:inline">
                1-3 switch · A alerts · ? guide
              </span>
              <span className="rounded border border-border px-2 py-1 font-mono tabular-nums">
                {state.replay?.active ? `Replay @ ${new Date(state.replay.cursorTs).toLocaleTimeString('en-GB')}` : 'Live'}
              </span>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto pb-4">
            {services.map((service) => (
              <TabsContent key={service.id} value={service.id} className="mt-0">
                {service.id === 'rta' ? (
                  <RtaView service={service} />
                ) : service.id === 'lwm' ? (
                  <LwmView service={service} />
                ) : service.id === 'opg' ? (
                  <OpgView service={service} />
                ) : (
                  <RawServiceView service={service} />
                )}
              </TabsContent>
            ))}
          </div>
        </Tabs>
      </main>

      <Notices />

      <StatusBar
        status={state.status}
        ingest={state.ingest}
        serviceCount={services.length}
        alertCount={activeAlerts}
      />
    </div>
  );
}
