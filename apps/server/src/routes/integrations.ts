import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { googleConfigSchema, googleLoginSchema, googleQuotaProject, jiraConfigSchema, microsoftConfigSchema } from '@spi/shared';
import { audit } from '../auth.js';
import { nowIso } from '../db/client.js';
import {
  adcFile,
  cancelGcloudLogin,
  gcloudLoginAllowed,
  gcloudLoginStatus,
  gcloudVersion,
  importUserLogin,
  loginCommand,
  OAUTH_SETUP_URLS,
  resetGcloudVersionCache,
  saveOAuthClient,
  startGcloudLogin,
} from '../integrations/gcloud.js';
import { GoogleSheets, credentialsKind, parseServiceAccount } from '../integrations/google.js';
import { JiraClient } from '../integrations/jira.js';
import { SharePoint } from '../integrations/sharepoint.js';
import { INTEGRATION_KINDS, getIntegration, integrationStatus, publicIntegrations, saveIntegration, type IntegrationKind } from '../integrations/store.js';
import { restartJiraPoller } from '../matrix/poller.js';

const LABEL: Record<IntegrationKind, string> = { jira: 'Jira', google: 'Google', microsoft: 'Microsoft' };

function zodError(issues: Array<{ path: (string | number)[]; message: string }>) {
  return issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');
}

async function testIntegration(kind: IntegrationKind): Promise<string> {
  if (kind === 'jira') {
    const cfg = getIntegration('jira');
    if (!cfg) throw Object.assign(new Error('Save the Jira settings first.'), { statusCode: 400 });
    return new JiraClient(cfg).testConnection();
  }
  if (kind === 'google') {
    const cfg = getIntegration('google');
    if (!cfg) throw Object.assign(new Error('Sign in with Google or upload a key first.'), { statusCode: 400 });
    const g = new GoogleSheets(cfg);
    await g.accessToken();
    return cfg.mode === 'user'
      ? `Signed in to Google as ${g.email ?? 'your account'}. Sheets you can edit can be linked.`
      : `Signed in to Google as ${g.email}. Share each sheet with this address as Editor.`;
  }
  const cfg = getIntegration('microsoft');
  if (!cfg) throw Object.assign(new Error('Save the Microsoft settings first.'), { statusCode: 400 });
  await new SharePoint(cfg).accessToken();
  return 'Signed in to Microsoft Graph with the app registration.';
}

/** Integration credentials. Stored encrypted; responses carry only masked hints. */
export function registerIntegrationRoutes(app: FastifyInstance) {
  app.get('/api/integrations', async () => publicIntegrations());

  app.put('/api/integrations/jira', async (req, reply) => {
    const parsed = jiraConfigSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: zodError(parsed.error.issues) });
    const prev = getIntegration('jira');
    const token = parsed.data.token ?? prev?.token;
    if (!token) return reply.code(400).send({ error: 'Enter the Jira API token.' });
    if (parsed.data.authType === 'cloud' && !parsed.data.email) return reply.code(400).send({ error: 'Enter the email of the Jira account the token belongs to.' });
    saveIntegration('jira', { baseUrl: parsed.data.baseUrl.replace(/\/+$/, ''), authType: parsed.data.authType, email: parsed.data.email, token, pollMinutes: parsed.data.pollMinutes });
    audit('integration.update', 'jira', parsed.data.baseUrl);
    restartJiraPoller();
    return publicIntegrations().jira;
  });

  app.put('/api/integrations/google', async (req, reply) => {
    const parsed = googleConfigSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: zodError(parsed.error.issues) });
    if (!parsed.data.serviceAccountJson) return reply.code(400).send({ error: 'Upload the service account key (.json).' });
    try {
      if (credentialsKind(parsed.data.serviceAccountJson) === 'user') {
        const account = await importUserLogin(parsed.data.serviceAccountJson, 'file');
        audit('integration.update', 'google', `user login ${account ?? ''} from file`.trim());
        return publicIntegrations().google;
      }
      const sa = parseServiceAccount(parsed.data.serviceAccountJson);
      saveIntegration('google', { serviceAccountJson: parsed.data.serviceAccountJson, clientEmail: sa.client_email });
      audit('integration.update', 'google', sa.client_email);
      return publicIntegrations().google;
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/integrations/google/gcloud', async (req) => {
    const allowed = gcloudLoginAllowed();
    if ((req.query as { refresh?: string }).refresh === '1') resetGcloudVersionCache();
    return {
      allowed,
      version: allowed ? await gcloudVersion() : null,
      savedLogin: fs.existsSync(adcFile()),
      command: loginCommand(),
      setupUrls: OAUTH_SETUP_URLS,
      login: gcloudLoginStatus(),
    };
  });

  app.post('/api/integrations/google/gcloud-login', async (req, reply) => {
    const parsed = googleLoginSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: zodError(parsed.error.issues) });
    const { useExisting, quotaProject, oauthClientJson } = parsed.data;
    try {
      if (oauthClientJson) {
        saveOAuthClient(oauthClientJson);
        audit('integration.update', 'google', 'OAuth client file saved');
      }
      if (useExisting) {
        const file = adcFile();
        if (!fs.existsSync(file)) return reply.code(400).send({ error: `No gcloud login was found on this computer. Run: ${loginCommand()}` });
        const account = await importUserLogin(fs.readFileSync(file, 'utf8'), 'gcloud', quotaProject || null);
        audit('integration.update', 'google', `user login ${account ?? ''} from gcloud`.trim());
        return { login: gcloudLoginStatus(), google: publicIntegrations().google };
      }
      if (!gcloudLoginAllowed()) {
        return reply.code(400).send({ error: 'Signing in with gcloud only works when the app runs on your own computer. Upload a credentials file instead.' });
      }
      resetGcloudVersionCache();
      if (!(await gcloudVersion())) {
        return reply.code(400).send({ error: 'gcloud is not installed on this computer, or is not on PATH. Install the Google Cloud CLI, then try again.' });
      }
      const login = startGcloudLogin({
        quotaProject: quotaProject || null,
        onFinished: (ok, message) => audit('integration.google_login', 'google', ok ? message : `failed: ${message}`),
      });
      audit('integration.google_login', 'google', login.needsClient ? 'needs OAuth client' : 'started');
      return { login, google: publicIntegrations().google };
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/integrations/google/gcloud-login/cancel', async () => {
    if (cancelGcloudLogin()) audit('integration.google_login', 'google', 'cancelled');
    return { login: gcloudLoginStatus() };
  });

  app.patch('/api/integrations/google', async (req, reply) => {
    const parsed = z.object({ quotaProject: googleQuotaProject.or(z.literal('')) }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: zodError(parsed.error.issues) });
    const cfg = getIntegration('google');
    if (cfg?.mode !== 'user') return reply.code(400).send({ error: 'A quota project applies only when you sign in with your Google account.' });
    saveIntegration('google', { ...cfg, quotaProject: parsed.data.quotaProject || null });
    audit('integration.update', 'google', `quota project ${parsed.data.quotaProject || 'cleared'}`);
    return publicIntegrations().google;
  });

  app.delete('/api/integrations/google/oauth-client', async () => {
    saveOAuthClient(null);
    audit('integration.update', 'google', 'OAuth client file removed');
    return publicIntegrations().google;
  });

  app.put('/api/integrations/microsoft', async (req, reply) => {
    const parsed = microsoftConfigSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: zodError(parsed.error.issues) });
    const secret = parsed.data.clientSecret ?? getIntegration('microsoft')?.clientSecret;
    if (!secret) return reply.code(400).send({ error: 'Enter the client secret.' });
    saveIntegration('microsoft', { tenantId: parsed.data.tenantId, clientId: parsed.data.clientId, clientSecret: secret });
    audit('integration.update', 'microsoft', parsed.data.clientId);
    return publicIntegrations().microsoft;
  });

  app.post('/api/integrations/:kind/test', async (req, reply) => {
    const kind = (req.params as { kind: string }).kind as IntegrationKind;
    if (!INTEGRATION_KINDS.includes(kind)) return reply.code(404).send({ error: 'Not found' });
    try {
      const message = await testIntegration(kind);
      integrationStatus(kind, JSON.stringify({ ok: true, message, at: nowIso() }));
      audit('integration.test', kind, 'ok');
      return { ok: true, message };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      integrationStatus(kind, JSON.stringify({ ok: false, message, at: nowIso() }));
      audit('integration.test', kind, 'failed');
      return reply.code((err as { statusCode?: number }).statusCode ?? 502).send({ error: message });
    }
  });

  app.delete('/api/integrations/:kind', async (req, reply) => {
    const kind = (req.params as { kind: string }).kind as IntegrationKind;
    if (!INTEGRATION_KINDS.includes(kind)) return reply.code(404).send({ error: 'Not found' });
    saveIntegration(kind, null);
    audit('integration.delete', kind, `${LABEL[kind]} credentials removed`);
    if (kind === 'jira') restartJiraPoller();
    return { ok: true };
  });
}
