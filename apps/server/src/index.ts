import 'dotenv/config';
import http from 'node:http';
import { Server } from 'socket.io';
import { createLogger, setLogLevel } from './logger';
import { describeConfig, loadConfig } from './config/env';
import { openDatabase } from './db/database';
import { Platform } from './platform';
import { ArlApiClient } from './arlapi/client';
import { CommandPipeline } from './commands/pipeline';
import { createApp } from './http/app';
import { RealtimeGateway } from './realtime/gateway';
import { ReplayController } from './replay/controller';
import { createRtaModule } from './services/rta/rta.module';
import { createLwmModule } from './services/lwm/lwm.module';
import { createOpgModule } from './services/opg/opg.module';

const logger = createLogger('server');

async function main(): Promise<void> {
  const config = loadConfig();
  setLogLevel(config.logLevel);
  logger.info('ARL telemetry platform starting', describeConfig(config));

  const db = openDatabase({ file: config.db.file });
  const platform = new Platform({ config, logger, db });

  // Service modules: the only service-specific code in the deployment.
  platform.register(createRtaModule());
  platform.register(createLwmModule());
  platform.register(createOpgModule());

  const api = new ArlApiClient(config.api);
  const commands = new CommandPipeline(platform, api, config, logger.child('commands'));

  const app = createApp({ platform, config, logger, api, commands });
  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: config.http.corsOrigins.includes('*') ? true : config.http.corsOrigins },
    serveClient: false,
  });
  const replay = new ReplayController(platform, logger.child('replay'));
  const gateway = new RealtimeGateway(io, platform, replay, logger.child('realtime'));
  gateway.start();
  replay.begin();

  platform.start();

  // Retention is enforced hourly; telemetry older than RETENTION_HOURS is not
  // needed for replay and would otherwise grow the database without bound.
  const pruneTimer = setInterval(() => {
    try {
      db.prune(config.ingest.retentionHours);
    } catch (error) {
      logger.warn('prune failed', { error: (error as Error).message });
    }
  }, 3_600_000);
  pruneTimer.unref?.();

  // A wildcard host must also accept IPv6: clients that resolve `localhost` to
  // ::1 first (Node's http client and therefore the dev proxy among them) get
  // ECONNREFUSED against an IPv4-only socket. Listening with no host lets the
  // kernel pick a dual-stack [::] socket and serve both families.
  const bindHost = config.http.host === '0.0.0.0' || config.http.host === '::' ? undefined : config.http.host;

  await new Promise<void>((resolve) => {
    server.listen(config.http.port, bindHost, () => {
      const address = server.address();
      logger.info('dashboard listening', {
        url: `http://localhost:${config.http.port}`,
        bound: typeof address === 'object' && address ? address.address : config.http.host,
        broker: config.mqtt.url,
        api: config.api.baseUrl,
      });
      resolve();
    });
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info('shutting down', { signal });
    gateway.stop();
    replay.close();
    clearInterval(pruneTimer);
    await platform.stop();
    io.close();
    server.close();
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error: Error) => {
  logger.error('startup failed', { error: error.message, stack: error.stack });
  process.exit(1);
});
