# ARL Telemetry Platform

Operations console for the Astro-Research Laboratory: an MQTT ingestion engine, a
time-series store, and a React operator dashboard covering the **Radio Telescope
Array (RTA)**, **Local Weather Monitoring (LWM)** and **On-demand Power
Generation (OPG)** services.

```
apps/server      Node/TypeScript platform: MQTT ingest -> SQLite -> Socket.IO
apps/web         React + Vite operator dashboard (dark, no sign-in)
packages/shared  Wire contract shared by both (MQTT envelopes, topology, view models)
tools/sim-harness  Local broker, mock ARL API and spike tools (no Docker required)
resources/specs  The service specifications this implementation is built from
```

This project was built with AI assistance. The tools used, and what each of them
did, are declared in [Use of AI tools](#use-of-ai-tools) at the end of this file.

## Quick start

```bash
npm install --ignore-scripts            # see "Native module note" below
npm run dev                             # broker + mock ARL API + platform + client
npm run sim:rta                         # second terminal: the real RTA simulator
```

Then open <http://localhost:5173>. Without a publisher the dashboard has nothing
to show: RTA publishes `telemetry/normal` only every 120 s, so `npm run sim:rta`
(or `sim:lwm`, `sim:opg`) is what makes it move. Retained topology, state and the
last persisted samples are rendered immediately, even after a restart.

The API and the dashboard are also served from a single port by
`npm run build && npm start` (see *Deployment*).

### Running against the exam endpoints

`npm run dev` is a rehearsal: it starts its own broker and mock API and
*overrides* the addresses in `.env` to `127.0.0.1`. To run against the real
broker and the real ARL API, start the two processes on their own so `.env` is
read unchanged:

```bash
# .env: MQTT_BROKER_ADDRESS / MQTT_BROKER_PORT / MQTT_BROKER_USER /
#       MQTT_BROKER_PASSWORD / MQTT_TLS / ARL_API_ADDRESS / ARL_API_PORT
npm run dev:server        # platform on :4000
npm run dev:web           # vite on :5173, proxying /api and /socket.io
```

Check the first lines of the platform log: it prints the broker it authenticated
against and the API base URL. `curl localhost:4000/healthz` answers
`{"status":"ok","database":true,"broker":true}`. Nothing else changes: the same
views, alerts, controls and replay read exam data.

RTA publishes one burst of all 100 dishes roughly every two minutes, so a tab can
look two minutes old and still be healthy — the status bar reports staleness,
and the alert limits are evaluated on the arrival of a sample, not on a timer.

`npm run dev` starts four processes with prefixed logs:

| Process | Port | Purpose |
| --- | --- | --- |
| `broker` | 1883 | Aedes MQTT broker (stands in for the bundled Mosquitto container) |
| `api` | 8080 | Mock ARL API seeded from the real `researchers.csv` / `targets.csv` / `alert_limits.toml` |
| `server` | 4000 | The platform under test |
| `web` | 5173 | Vite dev server, proxying `/api` and `/socket.io` to `:4000` |

Headless: `npm run dev -- --no-web`, then `curl localhost:4000/api/health`.

### Simulators and commands

```bash
npm run sim:rta -- --speedup 10          # scaled clock, faster demo
npm run sim:lwm                          # weather stations + lightning
npm run sim:opg                          # solar / battery / diesel plant
npm run command -- --service rta --entity main --control set_target --value '"tgt-cen"' --researcher arl-b7m
```

The simulators are the exam's own binaries and read container paths
(`/assets/...`); the wrapper rewrites the configuration to the assets extracted
from the images and points them at the local broker and mock API. Researcher
codes come from the mock API's `researchers.csv` seed (`/docs` lists them).

### Native module note

`better-sqlite3` ships prebuilt binaries; the exam machine has no network route to
the prebuild host and `node-gyp` picks up the Anaconda Python. Build it against the
system Python once:

```bash
npm install --no-audit --no-fund --ignore-scripts
PYTHON=/usr/bin/python3 npm rebuild better-sqlite3 --build-from-source
```

## Configuration

Everything is environment driven (`apps/server/src/config/env.ts`, validated with
`zod`). No credential is hard-coded anywhere; copy `.env.example` to `.env`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MQTT_BROKER_ADDRESS` / `MQTT_BROKER_PORT` | `localhost` / `1883` | Broker the platform subscribes to |
| `MQTT_BROKER_USER` or `MQTT_BROKER_USERNAME` / `MQTT_BROKER_PASSWORD` | empty | Optional broker credentials (both spellings are accepted) |
| `MQTT_TLS` + `MQTT_TLS_CA_FILE` / `_CERT_FILE` / `_KEY_FILE` | `false` | Optional TLS material, read at startup |
| `ARL_API_ADDRESS` / `ARL_API_PORT` | `localhost` / `8080` | ARL API used to validate researcher codes |
| `ARL_API_TIMEOUT_MS` | `4000` | Per-request timeout before the API is treated as unavailable |
| `HTTP_PORT` / `HTTP_HOST` | `4000` / `0.0.0.0` | Dashboard + API listener |
| `CORS_ORIGIN` | `http://localhost:5173` | Comma separated allowed browser origins |
| `DATABASE_PATH` | `./data/arl.sqlite` | SQLite file (WAL mode) |
| `INGEST_QUEUE_CAPACITY` | `25000` | Bounded telemetry queue (drop-oldest) |
| `INGEST_BATCH_SIZE` | `500` | Rows per SQLite transaction |
| `INGEST_FLUSH_INTERVAL_MS` | `250` | Maximum delay before a queue drain |
| `COMMAND_ACK_TIMEOUT_MS` | `20000` | How long a command waits for its acknowledgement before it is stored as `timeout` |
| `RETENTION_HOURS` | `72` | Raw telemetry retention, pruned hourly |

### Troubleshooting

* **Stuck on `Connecting`, panels stay empty.** The platform listens on `[::]`
  (IPv4 and IPv6) because `localhost` resolves to `::1` on many hosts, but the
  Vite proxy targets `127.0.0.1:4000` explicitly: Node's HTTP client does not
  fall back to the other address family, so `http://localhost:4000` from inside
  the proxy would be refused. Keep both in mind if you front the platform with
  another proxy.
* **Connected, but nothing arrives.** Nothing is publishing. Start a simulator
  (`npm run sim:rta`) or push a message with `npm run command`.
* **Old-looking values.** A restart hydrates the live view from SQLite, so the
  dashboard shows the last known sample with its age rather than an empty table;
  RTA's next `telemetry/normal` burst is up to 120 s away.

## Architecture

### One shell, three plug-ins

Every ARL service speaks the same six topic families, so the platform
implements the *shell* once and lets services plug in through
`ServiceModule` (`apps/server/src/core/types.ts`):

```
arl/<svc>/$topology                     retained schema document
arl/<svc>/<entity>/telemetry/<stream>   periodic measurements
arl/<svc>/<entity>/state/<item>         retained state item
arl/<svc>/events/<kind>                 alert / scan / refuel events
arl/<svc>/cmd/<entity>/<control>        commands the platform publishes
arl/<svc>/ack/<command_id>              command acknowledgements
```

A module supplies only what is genuinely service specific:

```ts
interface ServiceModule {
  descriptor: ServiceDescriptor;                 // name, colour, topic root
  onTopology?(topology): void;                   // learn the contract
  onSamples?(batch): void; onState?(changes): void; onEvent?(event): void;
  registerSafeguards?(registry): void;           // preconditions for controls
  snapshot(view: DataView): ServiceSnapshot;     // derived view model
  routes?(deps): Router;                         // service-only detail endpoints
}
```

Ingestion, persistence, alert lifecycle, replay, transport and the generic
topology-driven UI live in the shell. Adding a fourth service means adding one
file and one entry in `services/registry.ts`.

### Two views, one derivation

`DataView` is implemented twice — `LiveDataView` over an in-memory newest-value
index, and `ReplayDataView` over SQLite rows at a cursor. Because both expose the
same interface, `snapshot()` is written once and produces correct output live and
in replay. That is what makes replay a platform feature instead of three
per-service features.

### Ingestion and backpressure

```
MQTT (QoS 1) -> parse -> { control plane: written inline }
                       -> { telemetry:     bounded ring buffer -> batch -> SQLite }
```

* Retained state, topology, events and acks are low volume and are written
  immediately, so a raised alert never waits behind a telemetry backlog.
* Telemetry is the high-rate path (a scan is ~100 messages/s). It goes through a
  fixed-capacity ring buffer that **drops the oldest sample** when the writer
  cannot keep up, and records the drop in the status bar instead of growing the
  process without bound.
* Writers commit one transaction per batch (`INGEST_BATCH_SIZE`), on a timer or
  as soon as the queue is full. The database runs in WAL mode with
  `synchronous=NORMAL`, which is the right trade for re-sendable telemetry.
* Sequence numbers are tracked per `(service, entity, stream)`: forward gaps are
  counted as loss, redelivered sequences are ignored, and a lower sequence
  (publisher restart) is not treated as a gap.

The status bar in the dashboard shows broker state, message rate, received,
stored, queue depth, dropped, sequence gaps and parse errors — the numbers a TA
needs to see when testing the ingestion engine.

### Storage

`data/arl.sqlite` holds `samples`, `states` + `state_history`, `events`,
`topology`, `alerts` + `alert_audit`, `commands` and `scan_images`. Charts read
bucketed aggregates through `json_extract(data, '$.field')`, so a new telemetry
field needs no migration — the `$topology` document is the schema. Field names are
validated against `^[A-Za-z][A-Za-z0-9_]{0,63}$` before they reach a JSON path.

### Alert lifecycle

Services publish a *condition* (`raised` / `cleared`) under a stable `alert_id`.
The platform layers the operator workflow on top: acknowledge and resolve, each
recording the researcher (validated against the ARL API), a timestamp and a cause,
plus an append-only audit trail. Cleared alerts stay open until a researcher
resolves them.

Acknowledgement comes first and is enforced: resolving an alert nobody
acknowledged is `409 not_acknowledged`, in the browser and on the server. A
resolve that quietly filled in the resolver as the acknowledger would put a
signature in the audit trail that nobody gave. The annunciator splits the three
buckets — **Active** (conditions the service is reporting now, plus anything
already acknowledged), **Cleared** (the condition is gone but nobody has signed
it off) and **Resolved**. Only the first is counted in the header badge and the
service pills: a scan clears ~90 per-dish warnings a minute, and a four-digit
badge teaches the operator to ignore it.

The bell in the header opens the **annunciator** — every unresolved alert across
all three services, newest critical first. It signs both actions with one
researcher code, and the code must be cleared for the service that raised the
alert: `arl-b7m` is an RTA code and is refused on a weather alert. Resolving
without a cause is refused in the browser and again on the server
(`400 cause_required`); an unknown alert is `404 unknown_alert`. Each row shows
who acknowledged it, when, the cause, and the last four audit entries.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/alerts` | Unresolved first, then severity, then recency (capped at 200) |
| `POST /api/alerts/acknowledge` | `{ key, researcher, note? }` |
| `POST /api/alerts/resolve` | `{ key, researcher, note }` — the note is the cause |

### Controls, acknowledgements and safeguards

A control is one REST call — `POST /api/services/:id/commands` with
`{ entity, control, value, researcher }` — because the *platform*, not the
browser, decides whether a command may be sent:

1. the researcher code is verified against the ARL API **for that service**;
2. the entity and control are checked against the service's own `$topology`;
3. the module's **safeguard** for that control runs against the live view;
4. the envelope `{command_id, researcher, value}` is published to
   `arl/<svc>/cmd/<entity>/<control>`;
5. the platform waits for `arl/<svc>/ack/<command_id>` and records the outcome.

Safeguards are the spec's preconditions, expressed in the units the operator
sees: a sample interval must be a multiple of 10 s, the pan is only refilled
below 195 mm, a generator is only stopped while it is running, a dish target
cannot change mid-scan. A refused command never reaches the broker; it is stored
as `blocked` with the reason the operator reads on screen.

Feedback is the acknowledgement stream, not the click: `accepted`,
`in_progress` (with `progress` and `detail`), `completed`, or
`rejected` / `failed` / `timeout`. The platform holds the record open until
`arl/<svc>/ack/<command_id>` arrives; if nothing answers within
`COMMAND_ACK_TIMEOUT_MS` the command is stored as `timeout`, and if the broker is
down it is stored as `failed / broker_unavailable`. A dead simulator can never
leave a button spinning: every command reaches a terminal state that the console
renders.

Researcher codes are cached in `localStorage` for convenience, never on the
server; the server keeps only the code that signed each record.

### Replay

Replay is a platform feature, not a per-service one. `ReplayController` owns a
cursor over the whole stored history and swaps the platform's `DataView` for a
`ReplayDataView` while a cursor is active; the modules' `snapshot()` functions
never learn that they are looking at the past.

* The window is 15 minutes wide, so a scrub shows a coherent slice rather than one
  message.
* Speeds are 1x, 5x, 20x and 60x, forwards or backwards; the cursor stops at the
  ends of the recorded extent instead of wrapping.
* The cursor ticks every 500 ms and a full frame (all three snapshots + alerts at
  that instant) is pushed at most once a second.
* Commands are refused with `409 replay_active` while a cursor is active, and every
  control console says so: safeguards would otherwise be evaluated against stale
  telemetry.

Replay follows the same contextual views as live data — the dish grid, the station
map and the power plant all re-render from the cursor, including the RTA scan
image, which the module rebuilds from `scan_images` for frames that have one.
The transport bar sits under the header: **Replay**, **rewind / play-pause /
fast-forward**, a speed selector, a scrub slider and **live**.

### Reading the console

* Every service tab opens with the same identity bar: the service accent, a
  reachability badge, its unresolved alert count and how old the newest sample
  is. The age turns amber when a service goes quiet for more than two minutes.
* The header bell counts every unresolved alert across all three services, and
  each tab carries the same figure for its own service, so the numbers add up.
* `1`-`3` switch service, `A` opens the annunciator, `Esc` closes it. The
  annunciator filters by severity and by service, because one scan raises an
  alert per dish and a fault storm is unreadable without them.
* Notices — a lost broker, an unreachable researcher register — appear above the
  status bar and expire on their own; they are not buried in a log.
* A command's outcome is shown where it was sent: state, progress and the
  service's own words, followed by the audit list.

### Real-time transport

Socket.IO pushes one coherent snapshot per service per second (and skips
unchanged ones). Raw, topology-driven feeds are opt-in per client so 100 dishes at
1 Hz never flood a browser that is not looking at them.

## The question each tab answers

The service rubric asks whether the data is used to answer something a
researcher would actually ask. Each tab is built around one such question.

| Tab | The question | What answers it |
| --- | --- | --- |
| RTA | Which dishes can I trust tonight, and is the array fit to scan? | Per-dish health and temperature spread (grid, histogram, mean-vs-dish trend), sub-array scan state with per-command ack, the last reconstructed image with coverage, and SNR history. |
| LWM | Is it safe to send a technician, and is a reading local or regional? | Five station map with nearest-strike distance, wind speed against gust, all five stations on one temperature axis, soiling ratio and evaporation-pan level, and the visit preconditions the safeguards enforce. |
| OPG | Can the plant carry load until the next refuel? | Supply mode, generation against load, autonomy above reserve, battery SoC against diesel level, and solar performance ratio. |

## Security decisions

- A researcher code is a signature, not a session. Every acknowledge, resolve
  and control is verified against the ARL API *for the service that raised the
  condition*, so a code cleared for one service cannot sign for another. The
  result is cached briefly, but the cache is keyed by service.
- The verification endpoint is rate-limited per address (30 attempts a minute).
  A short code is guessable at machine speed, and an unlimited endpoint would be
  an oracle for the whole register.
- No credentials in the repository: `.env` is git-ignored, `.env.example` carries
  names only, and the broker password is read from the environment. TLS material
  is optional and referenced by path (`MQTT_TLS_CA_FILE`, …), never embedded.
- Nothing from a topic becomes a query. `$topology` is parsed and validated
  before SQLite sees a stream or a field name, service ids are checked against
  the registry, and every statement is prepared – a topic cannot become an
  arbitrary JSON path or an injection.
- Requests are validated before they become commands: a 400 means the request
  never became a command, a 200 with `state: "rejected"` means the service
  recorded it and refused it, a `409 replay_active` means the platform is showing
  history. The distinction is deliberate: an operator must be able to tell
  "my request was malformed" from "the array said no".

## Testing

```bash
npm test          # vitest: topic parsing, ingestion pipeline, alert lifecycle
npm run typecheck # tsc for server and client
npm run verify    # end-to-end against a running stack (see below)
```

`npm run verify` is the honest check: it talks to the real broker, the real ARL
API and the real database, and asserts that all three services carry recent data,
that the command pipeline accepts, blocks and refuses for the right reasons, that
an alert can be raised over MQTT and acknowledged and resolved over HTTP with an
audit trail, and that replay drives every service view and locks the controls.
56 checks, no mocks; it exits non-zero on the first broken assumption.

The unit tests start an in-process Aedes broker, publish real envelopes through
the platform, and assert persistence, sequence-gap accounting, alert state
transitions and replay reads. The fault suite (`test/faults.test.ts`) does the
unpleasant things: it kills the broker under a running platform, asserts the
console reports it down and refuses to publish, brings the broker back on the
same port and asserts ingestion resumes; then it overflows a five-slot write
queue and asserts the platform sheds load, never grows past its capacity and
still flushes what it kept.

```bash
npm test   # 18 tests: topics, ingestion, alert lifecycle, env, faults
```

## Deployment

```bash
npm run build     # vite build -> apps/web/dist
npm start         # platform serves the API and the static client on HTTP_PORT
```

## Manual smoke test (ingestion engine)

With `npm run dev` running:

```bash
# 1. Publish a topology (retained): the tab should show "topology" and its streams
npx mqtt_pub -h localhost -t 'arl/rta/$topology' -r -m '{"v":1,"service":"rta","version":"1",...}'

# 2. Publish telemetry: the row appears in the stream table within a second
npx mqtt_pub -h localhost -t 'arl/rta/dish-001/telemetry/normal' \
  -m '{"v":1,"ts":1793600000000,"seq":1,"entity":"dish-001","temperature_k":290.5}'

# 3. Publish an alert event: the header alert badge increments
npx mqtt_pub -h localhost -t 'arl/rta/events/alert' \
  -m '{"v":1,"ts":1793600000000,"entity":"dish-001","alert_id":"rta-test-1","type":"dish_temperature","severity":"critical","state":"raised","value":348.4,"limit":340,"unit":"K"}'

# 4. Inspect the same data over HTTP
curl -s localhost:4000/api/ingest
curl -s localhost:4000/api/services/rta/raw
curl -s localhost:4000/api/alerts
```

### Controls and safeguards

```bash
# 15 s is refused by the module (must be a multiple of 10 s); 30 s is published
curl -s -X POST localhost:4000/api/services/lwm/commands -H 'content-type: application/json' \
  -d '{"entity":"site-1","control":"sample_interval","value":15,"researcher":"arl-as3"}'
curl -s -X POST localhost:4000/api/services/lwm/commands -H 'content-type: application/json' \
  -d '{"entity":"site-1","control":"sample_interval","value":30,"researcher":"arl-as3"}'

# a code from another service is refused
curl -s -X POST localhost:4000/api/services/rta/commands -H 'content-type: application/json' \
  -d '{"entity":"main","control":"start_scan","value":null,"researcher":"arl-as3"}'
```

In the dashboard, verify a code in a service tab, then press a button: the row in
the command list moves `accepted -> in_progress -> completed`, and steps through
`in_progress` with a progress figure on the long ones (`request_recalibration`,
`service_anemometer`). A blocked command shows the safeguard's sentence instead.

### Alerts

```bash
# raise a weather alert, then acknowledge and resolve it (the code must be cleared
# for the service that raised it: arl-as3 LWM, arl-f2l OPG, arl-b7m RTA)
curl -s -X POST localhost:4000/api/alerts/acknowledge -H 'content-type: application/json' \
  -d '{"key":"<key from GET /api/alerts>","researcher":"arl-as3","note":"looking"}'
curl -s -X POST localhost:4000/api/alerts/resolve -H 'content-type: application/json' \
  -d '{"key":"<key>","researcher":"arl-as3","note":"sensor reseated"}'
```

In the dashboard, click the bell: acknowledge a row, then try to resolve it without
a cause (refused), with a cause (resolved), and toggle to **Resolved** to read the
audit trail.

### Replay

1. Press **last 15 min** under the header: the bar turns amber and the cursor
   lands on the newest stored sample. Or set a **period** (two date-time fields)
   and press **replay period** to review a chosen window; the server clamps it to
   what was actually recorded.
2. Use the speed selector and **play** at 20x — the clock, the dish grid, the
   station map and the alerts all move with the cursor. The line under the clock
   names what happened in the minute before the cursor (a scan start, a strike,
   an alert transition), so a replayed panel is never unexplained.
3. Press **rewind** to play backwards, pause, then drag the scrub slider.
4. Try any control while replay is active: it is disabled and the console says why;
   the API answers `409 replay_active` if called directly.
5. Press **live** to return: the views snap back to current telemetry.

## Rubric evidence

Where each requirement lives, and how to see it working.

| Requirement | Implementation | Verify |
| --- | --- | --- |
| TypeScript end to end, no `any` escapes | `tsc` strict on server, client and shared contract | `npm run typecheck` |
| MQTT ingestion, all six topic families | `apps/server/src/mqtt/ingest.ts`, `core/topics.ts` | publish any family; `/api/services/:id/raw` |
| Topology-driven, service-agnostic shell | `ServiceModule` in `core/types.ts`; `services/registry.ts` | a new service is one module + one registry entry |
| Backpressure and no unbounded growth | bounded ring buffer, drop-oldest, batch transactions (`mqtt/ingest.ts`) | status bar `queue` / `dropped`; `INGEST_QUEUE_CAPACITY` |
| Sequence-gap accounting | per `(service, entity, stream)` in `mqtt/ingest.ts` | status bar `gaps` |
| Time-series storage | SQLite WAL: `samples`, `states`, `state_history`, `events`, `alerts`, `alert_audit`, `commands`, `scan_images` | `data/arl.sqlite`; `/api/ingest` |
| Real-time dashboard, dark, no sign-in | `apps/web`, Socket.IO snapshots at 1 Hz | open <http://localhost:5173> |
| Three services, contextual views | `views/rta`, `views/lwm`, `views/opg` | switch tabs |
| Alerts: raise, clear, acknowledge, resolve, audit | `alerts/alertStore.ts`, `POST /api/alerts/*` | alert section above |
| Researcher validation against the ARL API | `arlapi/client.ts` (TTL cache, per-service clearance) | wrong-service code is refused |
| Controls with completion and failure feedback | `commands/pipeline.ts` (ack states, timeout, publish failure) | command list on each tab |
| Safeguards per control | `registerSafeguards` in each module (`core/safeguards.ts`) | blocked commands above |
| Safeguards use the researcher's limits | `SafeguardContext.limits` fetches `/v1/alert-limits/:service` per command: availability floor (`availability.min_active`), wind stow (`high_wind.warn_ms`), lightning radius (`lightning.max_km`) | disable a dish while 80 are in service → refused with the API's limit in the detail |
| Replay: play, pause, fast-forward, rewind | `replay/controller.ts` + `ReplayDataView` | replay section above |
| Replay period is the operator's choice | `ReplayBar` date-time picker → `replay:start {fromTs,toTs}`; the server clamps to the recorded extent | pick a window, watch `replay:state.fromTs/toTs` |
| Alerts and events in replay context | `ReplayFrame.events` (one minute before the cursor) + alerts pinned to the cursor | replay near a scan: the caption names the scan transition |
| Alerts say what to do next | `lib/alertGuidance.ts`: per-type next step plus the control that changes the condition; `open controls` switches tab and scrolls | open the annunciator on a `high_wind` or `dish_temperature_high` row |
| A critical does not wait for a click | full-width critical strip under the header with the newest message | raise a critical over MQTT while the drawer is closed |
| Comparison, not just history | array mean against the selected dish; five LWM stations on one axis; SoC against diesel | RTA/LWM/OPG chart row |
| Faults are tested, not asserted | `test/faults.test.ts`: broker loss and recovery, queue overflow | `npm test` |
| Configuration by environment | `config/env.ts` (zod), `.env.example` | change `HTTP_PORT`, restart |
| Reasoned input handling and secrets | topic and field validation before SQL, prepared statements, per-service researcher verification, 30 attempts/minute per address, `.env` git-ignored | *Security decisions* above |
| Robustness: broker drop, bad payloads, API outage | reconnect with an `offline` warning; parse errors counted; verifier degrades to `api_unavailable` | stop the broker or the mock API |
| Tests and documentation | `npm test` (18 in-process tests incl. faults), `npm run verify` (56 live checks), this file | `npm test` |

## Use of AI tools

Disclosed as required by the module's AI policy: two assistants were used, one to
plan and one to build, with the specifications as the source of truth for both.

| Tool | Role | What it contributed |
| --- | --- | --- |
| **Google Gemini** | Planning | Read the handout and the `arl-*-spec` documents, decomposed the brief into milestones, and wrote the implementation prompt handed to Qoder: the fixed stack, the three-service scope, the architecture (MQTT -> SQLite -> Socket.IO), the acceptance checks, and the execution protocol (one logical step per commit, verify before moving on, no regressions). |
| **Qoder** | Implementation | Worked from that prompt inside the repository: the ingestion engine, store, command pipeline, alert engine and replay controller (`apps/server`), the operator console (`apps/web`), the shared wire contract (`packages/shared`), the local broker/mock API/verifiers (`tools/sim-harness`), the tests, and this README. |

What stayed with the author, rather than the tools:

- the environment: real broker and ARL API addresses and credentials in `.env`, which the
  code reads and never hardcodes;
- acceptance testing: the console was exercised part by part (ingestion, topology, views,
  controls, alerts, replay, broker control) and every failure reported back was diagnosed
  and fixed before the next step;
- prioritisation: which rubric gaps to close, and which shortcuts to refuse;
- judgement calls on measured advice, for example *not* re-deriving target elevation in the
  client, because the simulator owns the site model. The platform surfaces the service's own
  `target_below_horizon` refusal in operator language instead of duplicating the ephemeris.

Everything claimed above is reproducible from this repository: `npm test` and
`npm run verify` run against code in the tree, not against a recording.
