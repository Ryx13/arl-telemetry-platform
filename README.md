# ARL Telemetry Platform

A real-time operations console for a fictional astronomy research site, the
Astro-Research Laboratory (ARL). It ingests MQTT telemetry, stores it as a time
series, and gives operators live views, alerts, safeguarded controls and full
replay of past data.

Built by Ryx as a university software project, with AI assistance. See
[Use of AI tools](#use-of-ai-tools) for who did what.

**Stack:** TypeScript, Node.js, Express, MQTT, SQLite, Socket.IO, React, Vite,
Tailwind CSS, Chart.js, Vitest

## What it does

The console covers three services. Each tab is built around a question its
operator needs to answer:

| Service | Question | What the tab shows |
| --- | --- | --- |
| **RTA**: Radio Telescope Array | Which dishes can I trust, and is the array fit to scan? | Dish health grid, temperature spread, scan state, reconstructed scan image, signal-to-noise history |
| **LWM**: Local Weather Monitoring | Is it safe to send a technician out? | Station map, nearest lightning strike, wind and gusts, temperature across all stations |
| **OPG**: On-demand Power Generation | Can the plant carry the load until the next refuel? | Supply mode, generation against load, battery and diesel levels, solar performance |

Across all three:

- **Live updates** pushed to the browser once a second.
- **Alerts** that must be acknowledged before they can be resolved, with an audit
  trail of who did what and why.
- **Safeguarded controls.** The server checks the operator's code, the control and
  its preconditions before a command is published, then tracks it to a final state.
- **Replay** of any recorded period at 1x to 60x, forwards or backwards. Controls
  are locked while replay is active.

## Architecture

```
MQTT broker -> ingest -> SQLite -> snapshots -> Socket.IO -> React dashboard
                  ^                                               |
                  +------- commands and acknowledgements <--------+
```

```
apps/server        MQTT ingest, storage, alerts, commands, replay, HTTP API
apps/web           React operator dashboard
packages/shared    Types shared by the server and the dashboard
tools/sim-harness  Local MQTT broker, mock ARL API and test tools
resources/sim      Simulator configuration and image metadata
```

### Design decisions

- **One shell, three plug-ins.** Ingestion, storage, alerts and replay are written
  once. A service adds its own view model and safeguards through the
  `ServiceModule` interface in `apps/server/src/core/types.ts`.
- **Live and replay share the same code.** Both implement one `DataView`
  interface, so each service's `snapshot()` works on current or past data.
- **Bounded ingestion.** Telemetry passes through a fixed-size queue that drops the
  oldest sample when the database falls behind, and the status bar reports the
  drop. State, alerts and acknowledgements skip the queue.
- **The server decides, not the browser.** Operator codes are checked per service,
  so a code cleared for weather cannot start a telescope scan.
- **Input is validated before it reaches SQL.** Topic and field names are checked,
  statements are prepared, and code verification is rate-limited.

### MQTT topics

```
arl/<service>/$topology                     schema of the service (retained)
arl/<service>/<entity>/telemetry/<stream>   periodic measurements
arl/<service>/<entity>/state/<item>         current state (retained)
arl/<service>/events/<kind>                 alerts and other events
arl/<service>/<entity>/cmd/<control>        commands sent by the platform
arl/<service>/ack/<command_id>              command acknowledgements
```

## Getting started

You need Node.js 18.18 or later. Docker is not required.

```bash
git clone https://github.com/Ryx13/arl-telemetry-platform.git
cd arl-telemetry-platform
npm install
npm run dev
```

Open <http://localhost:5173>. This starts a local MQTT broker, a mock ARL API, the
server and the dashboard.

### What to expect without the simulators

The simulators that generate full telemetry, and the seed data for the mock API,
were supplied separately and are **not in this repository**. The dashboard will
start mostly empty, and operator codes cannot be verified, so controls stay locked.

You can still see the pipeline work. With `npm run dev` running, raise an alert
from a second terminal:

```bash
npx mqtt_pub -h 127.0.0.1 -t 'arl/rta/events/alert' \
  -m '{"v":1,"ts":'"$(date +%s)"'000,"entity":"dish-001","alert_id":"demo-1","type":"dish_temperature","severity":"critical","state":"raised","value":348.4,"limit":340,"unit":"K"}'
```

The alert appears in the dashboard, and in the API:

```bash
curl -s http://localhost:4000/api/alerts
curl -s http://localhost:4000/api/health
```

If you have the simulator binaries, place them in `resources/sim/arl-sim/bin` and
run `npm run sim:rta`, `npm run sim:lwm` or `npm run sim:opg`. To use your own seed
data for the mock API, set `MOCK_API_SEED_DIR` to a folder containing
`researchers.csv`, `targets.csv` and `alert_limits.toml`.

## Configuration

Copy `.env.example` to `.env`. Every setting has a default. These are the main ones:

| Variable | Default | Purpose |
| --- | --- | --- |
| `MQTT_BROKER_ADDRESS`, `MQTT_BROKER_PORT` | `localhost`, `1883` | MQTT broker |
| `MQTT_BROKER_USER`, `MQTT_BROKER_PASSWORD` | empty | Broker sign-in, if needed |
| `MQTT_TLS` | `false` | Encrypted broker connection |
| `ARL_API_ADDRESS`, `ARL_API_PORT` | `localhost`, `8080` | API that verifies operator codes |
| `HTTP_PORT` | `4000` | Server port |
| `DATABASE_PATH` | `./data/arl.sqlite` | SQLite file |
| `RETENTION_HOURS` | `72` | How long raw telemetry is kept |

`npm run dev` always uses its own local broker and mock API. To use the addresses in
`.env`, run `npm run dev:server` and `npm run dev:web` in separate terminals.

## Testing

```bash
npm test            # 18 tests
npm run typecheck   # server and dashboard
```

The tests publish real messages through an in-process MQTT broker. They cover topic
parsing, ingestion, the alert lifecycle, replay and configuration. They also stop
the broker while the platform is running and overflow the write queue, to check
that it recovers.

`npm run verify` runs end-to-end checks against a running stack. It needs the
simulators.

## Production build

```bash
npm run build
npm start
```

The server then serves the API and the dashboard together at
<http://localhost:4000>.

## Use of AI tools

This project was built with two AI assistants, one to plan and one to build. The
project's written specifications were the source of truth for both.

| Tool | Role | What it contributed |
| --- | --- | --- |
| **Google Gemini** | Planning | Read the brief and service specifications, broke the work into milestones, and wrote the implementation prompt: the stack, scope, architecture, acceptance checks and working process. |
| **Qoder** | Implementation | Worked from that prompt to write the server, the dashboard, the shared types, the local broker, mock API and verification tools, the tests, and the original README. |

What stayed with the author:

- setting up the environment, including the real broker and API connections;
- acceptance testing of each part, and reporting failures until they were fixed;
- deciding which gaps to close and which shortcuts to refuse;
- design judgement calls, such as leaving target elevation to the simulator instead
  of recalculating it in the dashboard.

This README was later rewritten with help from Claude.

## Credits

The telescope image metadata comes from public releases by ESO, NASA, ESA, NRAO,
SARAO and others. Sources, credits and licences are listed in
[CREDITS.md](resources/sim/local-assets/rta/CREDITS.md). One asset, `meerkat-gc`, is
licensed for non-commercial use only.
