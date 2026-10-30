import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.SPI_DATA_DIR = `${process.env.SPI_DATA_DIR ?? '.vitest-data'}/google-login-${process.pid}`;
});

import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { closeDb, getDb } from '../src/db/client.js';
import { GoogleSheets } from '../src/integrations/google.js';
import { findGcloud, saveOAuthClient } from '../src/integrations/gcloud.js';
import { getIntegration } from '../src/integrations/store.js';

const FAKE_GCLOUD = path.resolve(__dirname, 'fixtures', 'fake-gcloud.cjs');
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

type Call = { url: string; init: RequestInit };

function mockGoogle(opts: { scope?: string; email?: string } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init: RequestInit = {}) => {
      const u = String(url);
      calls.push({ url: u, init });
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (u === 'https://oauth2.googleapis.com/token') {
        const form = new URLSearchParams(String(init.body));
        if (form.get('refresh_token') === 'revoked') return json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
        return json({ access_token: `access-for-${form.get('refresh_token')}`, expires_in: 3600 });
      }
      if (u.startsWith('https://oauth2.googleapis.com/tokeninfo')) {
        return json({ email: opts.email ?? 'dana.dev@acme.test', scope: opts.scope ?? `openid ${SHEETS_SCOPE} https://www.googleapis.com/auth/cloud-platform` });
      }
      if (u.includes('sheets.googleapis.com')) return json({ properties: { title: 'Matrix' }, sheets: [] });
      return json({}, 404);
    }),
  );
  return calls;
}

const adc = (refreshToken: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'authorized_user', client_id: 'cid', client_secret: 'csecret', refresh_token: refreshToken, ...extra });

describe('Google sign-in with gcloud', () => {
  let app: FastifyInstance;
  let cookie: string;
  let csrf: string;
  let gcloudDir: string;

  beforeAll(async () => {
    fs.rmSync(config.dataDir, { recursive: true, force: true });
    fs.mkdirSync(config.dataDir, { recursive: true });
    gcloudDir = path.join(config.dataDir, 'gcloud-config');
    fs.mkdirSync(gcloudDir, { recursive: true });
    process.env.CLOUDSDK_CONFIG = gcloudDir;
    process.env.SPI_GCLOUD_PATH = `node "${FAKE_GCLOUD}"`;
    app = await createApp();
    const res = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: 'test-password-1', confirmPassword: 'test-password-1' } });
    csrf = res.json().csrfToken;
    const setCookie = res.headers['set-cookie'];
    cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.FAKE_GCLOUD_MODE;
    saveOAuthClient(null);
  });

  afterAll(async () => {
    delete process.env.CLOUDSDK_CONFIG;
    delete process.env.SPI_GCLOUD_PATH;
    await app?.close();
    closeDb();
    fs.rmSync(config.dataDir, { recursive: true, force: true });
  });

  const get = (url: string) => app.inject({ method: 'GET', url, headers: { cookie } });
  const send = (method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: { cookie, 'x-spi-csrf': csrf }, payload: payload as object });
  async function waitForLogin() {
    for (let i = 0; i < 200; i++) {
      const s = (await get('/api/integrations/google/gcloud')).json().login;
      if (s.state !== 'waiting') return s;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('sign-in did not finish');
  }
  const secretsText = () => (getDb().prepare("SELECT value FROM settings WHERE key LIKE 'secret:%'").all() as Array<{ value: string }>).map((r) => r.value).join();

  it('signs in through gcloud, imports the login encrypted, and edits sheets as that person', async () => {
    const status = (await get('/api/integrations/google/gcloud?refresh=1')).json();
    expect(status).toMatchObject({ allowed: true, version: 'Google Cloud SDK 999.0.0', savedLogin: false });
    expect(status.command).toContain('gcloud auth application-default login --scopes=');
    expect(status.command).toContain(SHEETS_SCOPE);

    mockGoogle();
    const client = JSON.stringify({ installed: { client_id: 'org-client.apps.googleusercontent.com', client_secret: 'org-secret' } });
    const started = await send('POST', '/api/integrations/google/gcloud-login', { quotaProject: '', oauthClientJson: client });
    expect(started.statusCode).toBe(200);
    expect(started.json().login).toMatchObject({ state: 'waiting', needsClient: false });
    const done = await waitForLogin();
    expect(done).toMatchObject({ state: 'completed', message: 'Signed in to Google as dana.dev@acme.test.' });
    const args = JSON.parse(fs.readFileSync(path.join(gcloudDir, 'last_args.json'), 'utf8')).args as string[];
    expect(args.slice(0, 3)).toEqual(['auth', 'application-default', 'login']);
    expect(args.find((a) => a.startsWith('--scopes='))!.split('=')[1].split(',')).toEqual(
      expect.arrayContaining(['openid', SHEETS_SCOPE, 'https://www.googleapis.com/auth/cloud-platform']),
    );

    const listed = await get('/api/integrations');
    expect(listed.json().google).toMatchObject({ configured: true, mode: 'user', account: 'dana.dev@acme.test', quotaProject: 'cli-quota-1', via: 'gcloud' });
    expect(listed.body).not.toContain('refresh-from-cli');
    expect(listed.body).not.toContain('cli-secret');
    expect(secretsText()).not.toContain('refresh-from-cli');

    const calls = mockGoogle();
    const cfg = getIntegration('google')!;
    await new GoogleSheets(cfg).meta('1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789');
    expect(new URLSearchParams(String(calls[0].init.body)).get('grant_type')).toBe('refresh_token');
    const sheetsCall = calls.find((c) => c.url.includes('sheets.googleapis.com'))!;
    expect(sheetsCall.init.headers).toMatchObject({ Authorization: 'Bearer access-for-refresh-from-cli', 'x-goog-user-project': 'cli-quota-1' });

    const test = await send('POST', '/api/integrations/google/test');
    expect(test.json()).toMatchObject({ ok: true, message: expect.stringContaining('dana.dev@acme.test') });

    const quota = await send('PATCH', '/api/integrations/google', { quotaProject: 'team-sheets-01' });
    expect(quota.json()).toMatchObject({ quotaProject: 'team-sheets-01' });
    expect((await send('PATCH', '/api/integrations/google', { quotaProject: 'Bad Project!' })).statusCode).toBe(400);
  });

  it('uses an OAuth client file when given, removes the temporary copy, and explains a blocked sign-in', async () => {
    process.env.FAKE_GCLOUD_MODE = 'blocked';
    const client = JSON.stringify({ installed: { client_id: 'org-client.apps.googleusercontent.com', client_secret: 'org-secret' } });
    expect((await send('POST', '/api/integrations/google/gcloud-login', { oauthClientJson: '{"nope":1}' })).statusCode).toBe(400);
    const started = await send('POST', '/api/integrations/google/gcloud-login', { oauthClientJson: client });
    expect(started.statusCode).toBe(200);
    const failed = await waitForLogin();
    expect(failed.state).toBe('failed');
    expect(failed.message).toContain('Google blocked this sign-in');
    const last = JSON.parse(fs.readFileSync(path.join(gcloudDir, 'last_args.json'), 'utf8'));
    expect(last.clientFileExists).toBe(true);
    expect(fs.readdirSync(path.join(config.dataDir, 'google'))).toEqual([]);
    expect((await get('/api/integrations')).json().google.oauthClient).toBe(true);
    expect(secretsText()).not.toContain('org-secret');
    expect((await send('DELETE', '/api/integrations/google/oauth-client')).json().oauthClient).toBe(false);
  });

  it('surfaces a gcloud ERROR line even when it contains a URL', async () => {
    process.env.FAKE_GCLOUD_MODE = 'scopes';
    const client = JSON.stringify({ installed: { client_id: 'org-client.apps.googleusercontent.com', client_secret: 'org-secret' } });
    expect((await send('POST', '/api/integrations/google/gcloud-login', { oauthClientJson: client })).statusCode).toBe(200);
    const failed = await waitForLogin();
    expect(failed.state).toBe('failed');
    expect(failed.message).toContain('cloud-platform scope is required');
  });

  it('does not use the Cloud SDK sign-in app for Sheets until a Desktop OAuth client is uploaded', async () => {
    fs.rmSync(path.join(gcloudDir, 'last_args.json'), { force: true });
    const started = await send('POST', '/api/integrations/google/gcloud-login', {});
    expect(started.statusCode).toBe(200);
    expect(started.json().login).toMatchObject({
      state: 'failed',
      needsClient: true,
      message: expect.stringMatching(/Desktop app/i),
    });
    expect(fs.existsSync(path.join(gcloudDir, 'last_args.json'))).toBe(false);
  });

  it('allows one sign-in at a time and can cancel it', async () => {
    process.env.FAKE_GCLOUD_MODE = 'hang';
    const client = JSON.stringify({ installed: { client_id: 'org-client.apps.googleusercontent.com', client_secret: 'org-secret' } });
    expect((await send('POST', '/api/integrations/google/gcloud-login', { oauthClientJson: client })).statusCode).toBe(200);
    for (let i = 0; i < 100 && !(await get('/api/integrations/google/gcloud')).json().login.authUrl; i++) await new Promise((r) => setTimeout(r, 50));
    expect((await get('/api/integrations/google/gcloud')).json().login).toMatchObject({
      state: 'waiting',
      authUrl: 'https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=fake',
    });
    expect((await send('POST', '/api/integrations/google/gcloud-login', {})).statusCode).toBe(409);
    const cancelled = await send('POST', '/api/integrations/google/gcloud-login/cancel');
    expect(cancelled.json().login).toMatchObject({ state: 'failed', message: 'Sign-in was cancelled.' });
  });

  it('imports an existing gcloud login or an uploaded login file, and rejects logins without Sheets access', async () => {
    fs.writeFileSync(path.join(gcloudDir, 'application_default_credentials.json'), adc('existing-refresh'));
    expect((await get('/api/integrations/google/gcloud')).json().savedLogin).toBe(true);
    mockGoogle({ email: 'sam.architect@acme.test' });
    const existing = await send('POST', '/api/integrations/google/gcloud-login', { useExisting: true, quotaProject: 'my-quota-01' });
    expect(existing.statusCode).toBe(200);
    expect(existing.json().google).toMatchObject({ mode: 'user', account: 'sam.architect@acme.test', quotaProject: 'my-quota-01', via: 'gcloud' });

    mockGoogle({ scope: 'openid https://www.googleapis.com/auth/cloud-platform' });
    const noSheets = await send('PUT', '/api/integrations/google', { serviceAccountJson: adc('cloud-only') });
    expect(noSheets.statusCode).toBe(400);
    expect(noSheets.json().error).toContain('does not allow access to Google Sheets');
    expect(getIntegration('google')).toMatchObject({ refreshToken: 'existing-refresh' });

    mockGoogle();
    const revoked = await send('PUT', '/api/integrations/google', { serviceAccountJson: adc('revoked') });
    expect(revoked.json().error).toContain('expired or was signed out');

    const uploaded = await send('PUT', '/api/integrations/google', { serviceAccountJson: adc('uploaded-refresh') });
    expect(uploaded.json()).toMatchObject({ mode: 'user', via: 'file', account: 'dana.dev@acme.test' });
    expect(
      (await send('PUT', '/api/integrations/google', { serviceAccountJson: JSON.stringify({ type: 'impersonated_service_account' }) })).json().error,
    ).toContain('not supported');

    fs.rmSync(path.join(gcloudDir, 'application_default_credentials.json'));
    expect((await send('POST', '/api/integrations/google/gcloud-login', { useExisting: true })).json().error).toContain('No gcloud login was found');
  });

  it.skipIf(!findGcloud())('finds gcloud.cmd in the usual Windows install folder', () => {
    expect(findGcloud()!.toLowerCase().replace(/\\/g, '/')).toMatch(/google-cloud-sdk\/bin\/gcloud(\.cmd|\.exe)?$/);
  });

  it('turns the CLI sign-in off on hosted servers', async () => {
    process.env.RENDER = 'true';
    try {
      expect((await get('/api/integrations/google/gcloud')).json()).toMatchObject({ allowed: false, version: null });
      expect((await send('POST', '/api/integrations/google/gcloud-login', {})).json().error).toContain('only works when the app runs on your own computer');
    } finally {
      delete process.env.RENDER;
    }
  });
});
