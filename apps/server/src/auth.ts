import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getDb, nowIso, newId } from './db/client.js';
import { config } from './config.js';

export type SessionRow = { id: string; csrf: string; expires_at: string; user_id: string | null };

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

/** Real app: each operator has an account. Tests keep the old auto-session. */
export function accountsRequired() {
  return !config.isTest;
}

/** Routes that must work before a session exists (status, login, register). */
export function isPublicApiPath(url: string) {
  const path = url.split('?')[0];
  return (
    path === '/api/health' ||
    path.startsWith('/api/auth/status') ||
    path.startsWith('/api/auth/setup') ||
    path.startsWith('/api/auth/login') ||
    path.startsWith('/api/auth/register')
  );
}

function userCount() {
  return (getDb().prepare('SELECT COUNT(*) AS c FROM app_users').get() as { c: number }).c;
}

function userById(id: string) {
  return getDb().prepare('SELECT id, email, name FROM app_users WHERE id = ?').get(id) as { id: string; email: string; name: string } | undefined;
}

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function publicUser(session: SessionRow | null) {
  const user = session?.user_id ? userById(session.user_id) : null;
  return user ?? null;
}

export function registerAuth(app: FastifyInstance) {
  app.get('/api/auth/status', async (req, reply) => {
    if (accountsRequired()) {
      const session = getSession(req);
      const user = publicUser(session);
      return {
        accountsRequired: true,
        passwordRequired: false,
        setupRequired: false,
        authenticated: Boolean(user),
        hasUsers: userCount() > 0,
        user,
        csrfToken: session?.csrf,
      };
    }
    if (!passwordLockEnabled()) {
      const existing = getSession(req);
      if (existing) {
        return { passwordRequired: false, setupRequired: false, authenticated: true, accountsRequired: false, csrfToken: existing.csrf, user: publicUser(existing) };
      }
      const session = createSession();
      setCookie(reply, session.id);
      return { passwordRequired: false, setupRequired: false, authenticated: true, accountsRequired: false, csrfToken: session.csrf, user: null };
    }
    const session = getSession(req);
    return {
      passwordRequired: true,
      setupRequired: !hasSetup(),
      authenticated: Boolean(session),
      accountsRequired: false,
      csrfToken: session?.csrf,
      user: publicUser(session),
    };
  });

  app.post('/api/auth/register', async (req, reply) => {
    const body = req.body as { email?: string; name?: string; password?: string };
    const email = normalizeEmail(body?.email ?? '');
    const name = (body?.name ?? '').trim();
    const password = body?.password ?? '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
      return reply.code(400).send({ error: 'Enter a valid email address.' });
    }
    if (name.length < 1 || name.length > 80) return reply.code(400).send({ error: 'Enter your name.' });
    if (password.length < 8) return reply.code(400).send({ error: 'Password must be at least 8 characters' });
    const exists = getDb().prepare('SELECT id FROM app_users WHERE email = ?').get(email);
    if (exists) return reply.code(409).send({ error: 'An account with that email already exists.' });
    const id = newId('usr_');
    const first = userCount() === 0;
    getDb()
      .prepare('INSERT INTO app_users(id, email, name, password_hash, created_at) VALUES(?,?,?,?,?)')
      .run(id, email, name, await hashPassword(password), nowIso());
    if (first) {
      for (const table of ['environments', 'runs', 'matrix_links', 'validations', 'comparisons', 'personas', 'schedules']) {
        getDb().prepare(`UPDATE ${table} SET user_id = ? WHERE user_id IS NULL`).run(id);
      }
    }
    const session = createSession(id);
    setCookie(reply, session.id);
    return { ok: true, csrfToken: session.csrf, user: { id, email, name } };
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
    const body = req.body as { email?: string; password?: string };
    if (body?.email) {
      const email = normalizeEmail(body.email);
      const user = getDb().prepare('SELECT id, email, name, password_hash FROM app_users WHERE email = ?').get(email) as
        | { id: string; email: string; name: string; password_hash: string }
        | undefined;
      if (!user || !(await verifyPassword(body.password ?? '', user.password_hash))) {
        return reply.code(401).send({ error: 'Invalid email or password' });
      }
      const session = createSession(user.id);
      setCookie(reply, session.id);
      return { ok: true, csrfToken: session.csrf, user: { id: user.id, email: user.email, name: user.name } };
    }
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get('password_hash') as
      | { value: string }
      | undefined;
    if (!row) return reply.code(400).send({ error: 'Setup required' });
    const password = body?.password ?? '';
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
    if (accountsRequired() && !session.user_id) return reply.code(401).send({ error: 'Unauthorized' });
    return { authenticated: true, csrfToken: session.csrf, setupRequired: false, user: publicUser(session) };
  });
}

function createSession(userId: string | null = null) {
  const id = newId();
  const csrf = newId();
  const created = nowIso();
  const expires = new Date(Date.now() + config.sessionTtlHours * 3600_000).toISOString();
  getDb()
    .prepare('INSERT INTO sessions(id, csrf, created_at, expires_at, user_id) VALUES(?,?,?,?,?)')
    .run(id, csrf, created, expires, userId);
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

export function getSession(req: FastifyRequest): SessionRow | null {
  const sid = req.cookies?.[COOKIE];
  if (!sid) return null;
  const row = getDb()
    .prepare('SELECT id, csrf, expires_at, user_id FROM sessions WHERE id = ?')
    .get(sid) as SessionRow | undefined;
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
  if (accountsRequired() && !session.user_id) {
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
