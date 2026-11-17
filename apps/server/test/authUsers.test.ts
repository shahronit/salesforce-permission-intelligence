import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.SPI_DATA_DIR = `${process.env.SPI_DATA_DIR ?? '.vitest-data'}/auth-users-${process.pid}`;
});

import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { closeDb } from '../src/db/client.js';

describe('app user accounts', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    fs.rmSync(config.dataDir, { recursive: true, force: true });
    fs.mkdirSync(config.dataDir, { recursive: true });
    app = await createApp();
  });

  afterAll(async () => {
    await app?.close();
    closeDb();
    fs.rmSync(config.dataDir, { recursive: true, force: true });
  });

  it('auto-authenticates in the test environment without an account', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/status' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ authenticated: true, accountsRequired: false });
  });

  it('creates an account and signs in with email', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'Ada@Acme.test', name: 'Ada', password: 'long-enough' },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().user).toMatchObject({ email: 'ada@acme.test', name: 'Ada' });
    const cookie = String(created.headers['set-cookie']);
    const sid = /spi_session=([^;]+)/.exec(cookie)?.[1] ?? '';
    const csrf = created.json().csrfToken;
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { spi_session: sid } });
    expect(me.statusCode).toBe(200);

    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { 'x-spi-csrf': csrf }, cookies: { spi_session: sid } });
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'ada@acme.test', password: 'long-enough' },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().user.email).toBe('ada@acme.test');
  });
});
