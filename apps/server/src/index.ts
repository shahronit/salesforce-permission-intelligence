import fs from 'node:fs';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import { config } from './config.js';
import { getDb } from './db/client.js';
import { prepareHostedAuth, registerAuth, requireAuth } from './auth.js';
import { registerRoutes } from './routes/index.js';
import { markInterrupted } from './jobs/runner.js';
import { loadSchedules } from './scheduler.js';
import { restartJiraPoller, stopJiraPoller } from './matrix/poller.js';
import { cancelGcloudLogin } from './integrations/gcloud.js';
import { resumeSyncs } from './matrix/syncJob.js';
import { seedFixtureEnvironment } from './seed.js';

console.log('SPI server starting…');

fs.mkdirSync(config.dataDir, { recursive: true });
getDb();
const authBlock = await prepareHostedAuth();
if (authBlock) {
  console.error(authBlock);
  process.exit(1);
}
seedFixtureEnvironment();
markInterrupted();

const app = Fastify({
  logger: { level: 'info' },
  trustProxy: config.trustProxy,
});
await app.register(cookie);

app.addHook('onRequest', async (req, reply) => {
  if (!req.url.startsWith('/api/')) return;
  if (
    req.url.startsWith('/api/auth/status') ||
    req.url.startsWith('/api/auth/setup') ||
    req.url.startsWith('/api/auth/login') ||
    req.url === '/api/health'
  ) {
    return;
  }
  await requireAuth(req, reply);
});

registerAuth(app);
registerRoutes(app);

if (fs.existsSync(config.webDist)) {
  await app.register(staticFiles, { root: config.webDist, wildcard: false });
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
    return reply.sendFile('index.html');
  });
}

loadSchedules();
resumeSyncs();
restartJiraPoller();

await app.listen({ host: config.host, port: config.port });
app.log.info(`SPI listening on http://${config.host}:${config.port}`);

const shutdown = async () => {
  stopJiraPoller();
  cancelGcloudLogin();
  markInterrupted();
  await app.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// jsforce's Bulk 2.0 result stream can emit a late write-after-end error that nothing can catch.
process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
  if (err?.code === 'ERR_STREAM_WRITE_AFTER_END') {
    app.log.warn({ code: err.code }, 'Ignored late stream error from Salesforce client');
    return;
  }
  app.log.error(err, 'Uncaught exception');
  markInterrupted();
  process.exit(1);
});
