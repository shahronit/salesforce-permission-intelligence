import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getDb, nowIso, newId } from './db/client.js';
import { config } from './config.js';

const scryptAsync = promisify(scrypt);
const COOKIE = 'spi_session';

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  const buf = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${buf.toString('hex')}`;
}

async function verifyPassword(password: string, stored: string) {
  const [salt, hex] = stored.split(':');
  if (!salt || !hex) return false;
  const buf = (await scryptAsync(password, salt, 64)) as Buffer;
  const expected = Buffer.from(hex, 'hex');
  if (buf.length !== expected.length) return false;
  return timingSafeEqual(buf, expected);
}

function hasSetup() {
  return Boolean(getDb().prepare('SELECT value FROM settings WHERE key = ?').get('password_hash'));
}

export function passwordLockEnabled() {
  return Boolean(process.env.SPI_OPERATOR_PASSWORD);
}

export function registerAuth(app: FastifyInstance) {
  app.get('/api/auth/status', async (req, reply) => {
    if (!passwordLockEnabled()) {
      const existing = getSession(req);
      if (existing) {
        return { passwordRequired: false, setupRequired: false, authenticated: true, csrfToken: existing.csrf };
      }
      const session = createSession();
      setCookie(reply, session.id);
      return { passwordRequired: false, setupRequired: false, authenticated: true, csrfToken: session.csrf };
    }
    const session = getSession(req);
    return {
      passwordRequired: true,
      setupRequired: !hasSetup(),
      authenticated: Boolean(session),
      csrfToken: session?.csrf,
    };
  });

  app.post('/api/auth/setup', async (req, reply) => {
    if (hasSetup()) return reply.code(409).send({ error: 'Already configured' });
    const body = req.body as { password?: string; confirmPassword?: string };
    if (!body?.password || body.password.length < 8) {
      return reply.code(400).send({ error: 'Password must be at least 8 characters' });
    }
    if (body.password !== body.confirmPassword) {
      return reply.code(400).send({ error: 'Passwords do not match' });
    }
    const hash = await hashPassword(body.password);
    getDb().prepare('INSERT INTO settings(key, value) VALUES(?, ?)').run('password_hash', hash);
    const session = createSession();
    setCookie(reply, session.id);
    return { ok: true, csrfToken: session.csrf };
  });

  app.post('/api/auth/login', async (req, reply) => {
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get('password_hash') as
      | { value: string }
      | undefined;
    if (!row) return reply.code(400).send({ error: 'Setup required' });
    const password = (req.body as { password?: string })?.password ?? '';
    if (!(await verifyPassword(password, row.value))) {
      return reply.code(401).send({ error: 'Invalid password' });
    }
    const session = createSession();
    setCookie(reply, session.id);
    return { ok: true, csrfToken: session.csrf };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const sid = req.cookies?.[COOKIE];
    if (sid) getDb().prepare('DELETE FROM sessions WHERE id = ?').run(sid);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', async (req, reply) => {
    const session = getSession(req);
    if (!session) return reply.code(401).send({ error: 'Unauthorized' });
    return { authenticated: true, csrfToken: session.csrf, setupRequired: false };
  });
}

function createSession() {
  const id = newId();
  const csrf = newId();
  const created = nowIso();
  const expires = new Date(Date.now() + config.sessionTtlHours * 3600_000).toISOString();
  getDb()
    .prepare('INSERT INTO sessions(id, csrf, created_at, expires_at) VALUES(?,?,?,?)')
    .run(id, csrf, created, expires);
  return { id, csrf };
}

function setCookie(reply: FastifyReply, id: string) {
  reply.setCookie(COOKIE, id, {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.cookieSecure,
    path: '/',
    maxAge: config.sessionTtlHours * 3600,
  });
}

export function hostedAuthBlockReason(_host: string, hasPassword: boolean, bootstrap?: string) {
  if (hasPassword || !bootstrap) return null;
  if (bootstrap.length >= 8) return null;
  return 'SPI_OPERATOR_PASSWORD must be at least 8 characters.';
}

export async function prepareHostedAuth() {
  const bootstrap = process.env.SPI_OPERATOR_PASSWORD;
  const reason = hostedAuthBlockReason(config.host, hasSetup(), bootstrap);
  if (reason) return reason;
  if (!hasSetup() && bootstrap) {
    const hash = await hashPassword(bootstrap);
    getDb().prepare('INSERT INTO settings(key, value) VALUES(?, ?)').run('password_hash', hash);
  }
  return null;
}

export function getSession(req: FastifyRequest) {
  const sid = req.cookies?.[COOKIE];
  if (!sid) return null;
  const row = getDb()
    .prepare('SELECT id, csrf, expires_at FROM sessions WHERE id = ?')
    .get(sid) as { id: string; csrf: string; expires_at: string } | undefined;
  if (!row) return null;
  if (row.expires_at < nowIso()) {
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(sid);
    return null;
  }
  return row;
}

export async function requireAuth(req: FastifyRequest, reply: FastifyReply) {
  const session = getSession(req);
  if (!session) {
    return reply.code(401).send({ error: 'Unauthorized' });
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const header = String(req.headers['x-spi-csrf'] ?? '');
    if (!header || header !== session.csrf) {
      return reply.code(403).send({ error: 'Invalid CSRF token' });
    }
  }
}

export function audit(action: string, target?: string, detail?: string, actor = 'local-operator') {
  getDb()
    .prepare('INSERT INTO audit_log(ts, actor, action, target, detail) VALUES(?,?,?,?,?)')
    .run(nowIso(), actor, action, target ?? null, detail ?? null);
}
