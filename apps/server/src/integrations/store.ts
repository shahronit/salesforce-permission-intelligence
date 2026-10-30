import { getDb } from '../db/client.js';
import { getSecretJson, maskSecret, setSecretJson } from './secrets.js';

export type JiraConfig = { baseUrl: string; authType: 'cloud' | 'pat'; email: string; token: string; pollMinutes: number };
/** Saved before user logins existed, so `mode` may be missing on a service account config. */
export type GoogleServiceAccountConfig = { mode?: 'service_account'; serviceAccountJson: string; clientEmail: string };
/** A person's own Google login, taken from gcloud application-default credentials. */
export type GoogleUserConfig = {
  mode: 'user';
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  account: string | null;
  quotaProject: string | null;
  /** Whether the login came from the gcloud CLI or an uploaded credentials file. */
  via: 'gcloud' | 'file';
};
export type GoogleConfig = GoogleServiceAccountConfig | GoogleUserConfig;
export type MicrosoftConfig = { tenantId: string; clientId: string; clientSecret: string };

type Configs = { jira: JiraConfig; google: GoogleConfig; microsoft: MicrosoftConfig };
export type IntegrationKind = keyof Configs;
export const INTEGRATION_KINDS: IntegrationKind[] = ['jira', 'google', 'microsoft'];

export function getIntegration<K extends IntegrationKind>(kind: K): Configs[K] | null {
  return getSecretJson<Configs[K]>(`integration:${kind}`);
}

export function saveIntegration<K extends IntegrationKind>(kind: K, value: Configs[K] | null) {
  setSecretJson(`integration:${kind}`, value);
}

export function integrationStatus(kind: IntegrationKind, value: string) {
  getDb().prepare('INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)').run(`integration_status:${kind}`, value);
}

function lastStatus(kind: IntegrationKind) {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(`integration_status:${kind}`) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as { ok: boolean; message: string; at: string }) : null;
}

/** What the browser may see: settings and masked hints, never tokens or keys. */
export function publicIntegrations() {
  const jira = getIntegration('jira');
  const google = getIntegration('google');
  const ms = getIntegration('microsoft');
  const poll = getDb().prepare('SELECT value FROM settings WHERE key = ?').get('jira_last_poll') as { value: string } | undefined;
  return {
    jira: jira
      ? {
          configured: true,
          baseUrl: jira.baseUrl,
          authType: jira.authType,
          email: jira.email,
          pollMinutes: jira.pollMinutes,
          tokenHint: maskSecret(jira.token),
          lastTest: lastStatus('jira'),
          lastPoll: poll ? JSON.parse(poll.value) : null,
        }
      : { configured: false, lastPoll: null },
    google: {
      oauthClient: Boolean(getSecretJson('google_oauth_client')),
      ...(google
        ? google.mode === 'user'
          ? { configured: true, mode: 'user' as const, account: google.account, quotaProject: google.quotaProject, via: google.via, lastTest: lastStatus('google') }
          : { configured: true, mode: 'service_account' as const, clientEmail: google.clientEmail, lastTest: lastStatus('google') }
        : { configured: false }),
    },
    microsoft: ms
      ? { configured: true, tenantId: ms.tenantId, clientId: ms.clientId, secretHint: maskSecret(ms.clientSecret), lastTest: lastStatus('microsoft') }
      : { configured: false },
  };
}
