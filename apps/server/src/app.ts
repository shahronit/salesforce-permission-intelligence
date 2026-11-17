import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { isPublicApiPath, registerAuth, requireAuth } from './auth.js';
import { registerRoutes } from './routes/index.js';

export async function createApp() {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    if (isPublicApiPath(req.url)) return;
    await requireAuth(req, reply);
  });
  registerAuth(app);
  registerRoutes(app);
  return app;
}
