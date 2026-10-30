import crypto from 'node:crypto';
import { FILL_COLORS, type RawTab, type TabWrite } from '../matrix/types.js';
import { IntegrationError, requestJson } from './http.js';
import type { GoogleConfig, GoogleUserConfig } from './store.js';

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const SHEETS_SCOPES = [SHEETS_SCOPE, 'https://www.googleapis.com/auth/drive'];

type ServiceAccount = { client_email: string; private_key: string; token_uri?: string };

/** What a credentials file holds: a service account key, or a gcloud user login. */
export function credentialsKind(json: string): 'service_account' | 'user' {
  try {
    const type = (JSON.parse(json) as { type?: string }).type;
    if (type === 'authorized_user') return 'user';
    if (type === 'impersonated_service_account' || type === 'external_account') {
      throw new IntegrationError(
        'This credentials file type is not supported. Sign in with "gcloud auth application-default login" without --impersonate-service-account, or upload a service account key.',
        400,
      );
    }
  } catch (err) {
    if (err instanceof IntegrationError) throw err;
  }
  return 'service_account';
}

/** Reads an application-default credentials file written by gcloud for a person's login. */
export function parseUserCredentials(json: string): Pick<GoogleUserConfig, 'clientId' | 'clientSecret' | 'refreshToken' | 'quotaProject'> {
  let c: { type?: string; client_id?: string; client_secret?: string; refresh_token?: string; quota_project_id?: string };
  try {
    c = JSON.parse(json);
  } catch {
    throw new IntegrationError('The gcloud credentials file is not valid JSON.', 400);
  }
  if (c.type !== 'authorized_user' || !c.client_id || !c.client_secret || !c.refresh_token) {
    throw new IntegrationError('The file is not a gcloud login. Run "gcloud auth application-default login" and try again.', 400);
  }
  return { clientId: c.client_id, clientSecret: c.client_secret, refreshToken: c.refresh_token, quotaProject: c.quota_project_id || null };
}

/** Exchanges a gcloud login for an access token. */
export async function userAccessToken(cfg: Pick<GoogleUserConfig, 'clientId' | 'clientSecret' | 'refreshToken'>) {
  return requestJson<{ access_token: string; expires_in: number; scope?: string }>('Google sign-in', TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: cfg.refreshToken }),
  }).catch((err: unknown) => {
    if (err instanceof IntegrationError && /invalid_grant|expired|revoked/i.test(err.message)) {
      throw new IntegrationError('The Google login has expired or was signed out. Sign in with Google again.', 401);
    }
    throw err;
  });
}

/** The account and permissions behind an access token. The email is present when the login asked for it. */
export async function tokenInfo(accessToken: string) {
  const info = await requestJson<{ email?: string; scope?: string }>(
    'Google sign-in',
    `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`,
  );
  const scopes = (info.scope ?? '').split(/\s+/);
  return { email: info.email ?? null, canUseSheets: SHEETS_SCOPES.some((s) => scopes.includes(s)) };
}

/** Validates a service account key file and returns its email. */
export function parseServiceAccount(json: string): ServiceAccount {
  let sa: Partial<ServiceAccount> & { type?: string };
  try {
    sa = JSON.parse(json);
  } catch {
    throw new IntegrationError('The service account key is not valid JSON. Upload the .json key file from Google Cloud.', 400);
  }
  if (!sa.client_email || !sa.private_key) throw new IntegrationError('The key file has no client_email or private_key. Create a JSON key for a service account.', 400);
  try {
    crypto.createPrivateKey(sa.private_key);
  } catch {
    throw new IntegrationError('The private key in the key file could not be read.', 400);
  }
  return { client_email: sa.client_email, private_key: sa.private_key, token_uri: sa.token_uri };
}

export function spreadsheetIdFromUrl(url: string) {
  const m = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/);
  if (!m) throw new IntegrationError('This is not a Google Sheets link. Open the sheet and copy the address from the browser.', 400);
  return m[1];
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const quoteTab = (t: string) => `'${t.replace(/'/g, "''")}'`;

function colLetter(n: number) {
  let s = '';
  for (let x = n + 1; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

function rgb(hex: string) {
  return { red: parseInt(hex.slice(0, 2), 16) / 255, green: parseInt(hex.slice(2, 4), 16) / 255, blue: parseInt(hex.slice(4, 6), 16) / 255 };
}

/**
 * Google Sheets as a service account (the sheet must be shared with its email), or as a person signed in
 * with gcloud (the sheet must be editable by that person).
 */
export class GoogleSheets {
  private sa: ServiceAccount | null = null;
  private user: GoogleUserConfig | null = null;
  private token: { value: string; exp: number } | null = null;

  constructor(cfg: GoogleConfig) {
    if (cfg.mode === 'user') this.user = cfg;
    else this.sa = parseServiceAccount(cfg.serviceAccountJson);
  }

  get email() {
    return this.user ? this.user.account : this.sa!.client_email;
  }

  async accessToken() {
    if (this.token && this.token.exp > Date.now() + 60_000) return this.token.value;
    if (this.user) {
      const res = await userAccessToken(this.user);
      this.token = { value: res.access_token, exp: Date.now() + res.expires_in * 1000 };
      return res.access_token;
    }
    const sa = this.sa!;
    const aud = sa.token_uri ?? TOKEN_URL;
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({ iss: sa.client_email, scope: SHEETS_SCOPE, aud, iat: now, exp: now + 3600 }));
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${claims}`), sa.private_key);
    const res = await requestJson<{ access_token: string; expires_in: number }>('Google', aud, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claims}.${b64url(sig)}` }),
    });
    this.token = { value: res.access_token, exp: Date.now() + res.expires_in * 1000 };
    return res.access_token;
  }

  private async call<T>(url: string, init: RequestInit = {}) {
    const token = await this.accessToken();
    const quota = this.user?.quotaProject;
    try {
      return await requestJson<T>('Google Sheets', url, {
        ...init,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...(quota ? { 'x-goog-user-project': quota } : {}),
          ...(init.headers ?? {}),
        },
      });
    } catch (err) {
      if (this.user && err instanceof IntegrationError && /quota project|SERVICE_DISABLED|has not been used in project|is disabled/i.test(err.message)) {
        throw new IntegrationError(
          `${err.message} Set a quota project on the Google card: a Google Cloud project where you can use the Google Sheets API and where it is enabled.`,
          400,
        );
      }
      throw err;
    }
  }

  async meta(spreadsheetId: string) {
    return this.call<{ properties: { title: string }; sheets: Array<{ properties: { sheetId: number; title: string } }> }>(
      `${SHEETS}/${spreadsheetId}?fields=properties.title,sheets.properties(sheetId,title)`,
    );
  }

  async readTabs(spreadsheetId: string): Promise<{ title: string; tabs: RawTab[] }> {
    const meta = await this.meta(spreadsheetId);
    const titles = meta.sheets.map((s) => s.properties.title);
    const params = new URLSearchParams({ valueRenderOption: 'FORMATTED_VALUE', majorDimension: 'ROWS' });
    titles.forEach((t) => params.append('ranges', quoteTab(t)));
    const res = await this.call<{ valueRanges?: Array<{ values?: unknown[][] }> }>(`${SHEETS}/${spreadsheetId}/values:batchGet?${params}`);
    const tabs = titles.map((name, i) => ({
      name,
      grid: (res.valueRanges?.[i]?.values ?? []).map((row) => row.map((v) => String(v ?? '').trim())),
    }));
    return { title: meta.properties.title, tabs };
  }

  private async batch(spreadsheetId: string, requests: unknown[]) {
    for (let i = 0; i < requests.length; i += 500) {
      await this.call(`${SHEETS}/${spreadsheetId}:batchUpdate`, { method: 'POST', body: JSON.stringify({ requests: requests.slice(i, i + 500) }) });
    }
  }

  /**
   * A copy of a tab that keeps its formatting, merged cells, column widths and formulas: the source tab is
   * duplicated, and only the changed and added cells are written (sky blue). Extra note rows are inserted
   * only when rowOffset is greater than 0.
   */
  private async addCopiedTab(spreadsheetId: string, sourceSheetId: number, w: TabWrite) {
    const dup = await this.call<{ replies: Array<{ duplicateSheet: { properties: { sheetId: number } } }> }>(`${SHEETS}/${spreadsheetId}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ duplicateSheet: { sourceSheetId, newSheetName: w.title, insertSheetIndex: 10000 } }] }),
    });
    const sheetId = dup.replies[0].duplicateSheet.properties.sheetId;
    const firstAppended = w.rowOffset + w.sourceRowCount;
    const appendedRows = Math.max(0, w.grid.length - firstAppended);
    const width = Math.max(1, ...w.grid.map((r) => r.length));
    const setup: unknown[] = [];
    if (w.rowOffset > 0) {
      setup.push(
        { insertDimension: { range: { sheetId, dimension: 'ROWS', startIndex: 0, endIndex: w.rowOffset }, inheritFromBefore: false } },
        { unmergeCells: { range: { sheetId, startRowIndex: 0, endRowIndex: w.rowOffset } } },
        { repeatCell: { range: { sheetId, startRowIndex: 0, endRowIndex: w.rowOffset }, cell: { userEnteredFormat: {} }, fields: 'userEnteredFormat' } },
      );
    }
    if (appendedRows) setup.push({ appendDimension: { sheetId, dimension: 'ROWS', length: appendedRows + 5 } });
    if (setup.length) await this.batch(spreadsheetId, setup);

    const data: Array<{ range: string; majorDimension: 'ROWS'; values: string[][] }> = [];
    const at = (r: number, c: number) => `${quoteTab(w.title)}!${colLetter(c)}${r + 1}`;
    for (let r = 0; r < w.rowOffset; r++) {
      const row = w.grid[r] ?? [];
      if (row.some(Boolean)) data.push({ range: `${at(r, 0)}:${colLetter(Math.max(0, row.length - 1))}${r + 1}`, majorDimension: 'ROWS', values: [row] });
    }
    const written = new Set<string>();
    for (const f of w.fills) {
      if ((f.kind !== 'changed' && f.kind !== 'added') || f.r < w.rowOffset || f.r >= firstAppended || written.has(`${f.r}:${f.c}`)) continue;
      written.add(`${f.r}:${f.c}`);
      data.push({ range: at(f.r, f.c), majorDimension: 'ROWS', values: [[w.grid[f.r]?.[f.c] ?? '']] });
    }
    if (appendedRows) {
      const rows = w.grid.slice(firstAppended).map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ''));
      data.push({ range: `${at(firstAppended, 0)}:${colLetter(width - 1)}${firstAppended + rows.length}`, majorDimension: 'ROWS', values: rows });
    }
    for (let i = 0; i < data.length; i += 500) {
      await this.call(`${SHEETS}/${spreadsheetId}/values:batchUpdate`, {
        method: 'POST',
        body: JSON.stringify({ valueInputOption: 'RAW', data: data.slice(i, i + 500) }),
      });
    }
    await this.batch(spreadsheetId, [
      ...(w.rowOffset > 0
        ? [{ repeatCell: { range: { sheetId, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true } } }, fields: 'userEnteredFormat.textFormat.bold' } }]
        : []),
      ...w.fills.map((f) => ({
        repeatCell: {
          range: { sheetId, startRowIndex: f.r, endRowIndex: f.r + 1, startColumnIndex: f.c, endColumnIndex: f.c + 1 },
          cell: { userEnteredFormat: { backgroundColor: rgb(FILL_COLORS[f.kind]) } },
          fields: 'userEnteredFormat.backgroundColor',
        },
      })),
    ]);
  }

  /** Adds each tab and fills it. Values are written as plain text (RAW), so nothing is evaluated as a formula. */
  async addTabs(spreadsheetId: string, writes: TabWrite[]) {
    const sources = new Map((await this.meta(spreadsheetId)).sheets.map((s) => [s.properties.title, s.properties.sheetId]));
    for (const w of writes) {
      const sourceSheetId = w.sourceTab ? sources.get(w.sourceTab) : undefined;
      if (sourceSheetId !== undefined) {
        await this.addCopiedTab(spreadsheetId, sourceSheetId, w);
        continue;
      }
      const width = Math.max(1, ...w.grid.map((r) => r.length));
      const added = await this.call<{ replies: Array<{ addSheet: { properties: { sheetId: number } } }> }>(`${SHEETS}/${spreadsheetId}:batchUpdate`, {
        method: 'POST',
        body: JSON.stringify({
          requests: [{ addSheet: { properties: { title: w.title, gridProperties: { rowCount: Math.max(w.grid.length + 5, 50), columnCount: Math.max(width, 10) } } } }],
        }),
      });
      const sheetId = added.replies[0].addSheet.properties.sheetId;
      const padded = w.grid.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ''));
      for (let start = 0; start < padded.length; start += 5000) {
        const chunk = padded.slice(start, start + 5000);
        const range = `${quoteTab(w.title)}!A${start + 1}:${colLetter(width - 1)}${start + chunk.length}`;
        await this.call(`${SHEETS}/${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=RAW`, {
          method: 'PUT',
          body: JSON.stringify({ range, majorDimension: 'ROWS', values: chunk }),
        });
      }
      const requests: unknown[] = [
        ...w.boldRows.map((r) => ({
          repeatCell: {
            range: { sheetId, startRowIndex: r, endRowIndex: r + 1 },
            cell: { userEnteredFormat: { textFormat: { bold: true } } },
            fields: 'userEnteredFormat.textFormat.bold',
          },
        })),
        ...w.fills.map((f) => ({
          repeatCell: {
            range: { sheetId, startRowIndex: f.r, endRowIndex: f.r + 1, startColumnIndex: f.c, endColumnIndex: f.c + 1 },
            cell: { userEnteredFormat: { backgroundColor: rgb(FILL_COLORS[f.kind]) } },
            fields: 'userEnteredFormat.backgroundColor',
          },
        })),
      ];
      for (let i = 0; i < requests.length; i += 500) {
        await this.call(`${SHEETS}/${spreadsheetId}:batchUpdate`, { method: 'POST', body: JSON.stringify({ requests: requests.slice(i, i + 500) }) });
      }
    }
    return `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
  }
}
