import path from 'node:path';
import { FILL_COLORS, type TabWrite } from '../matrix/types.js';
import { IntegrationError, request, requestJson } from './http.js';
import type { MicrosoftConfig } from './store.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const FORMULA_PREFIX = /^[=+\-@\t\r]/;

export type DriveItem = { id: string; name: string; webUrl?: string; parentReference: { driveId: string; id: string } };

export function isSharePointUrl(url: string) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.endsWith('.sharepoint.com') || host === '1drv.ms' || host === 'onedrive.live.com' || host.endsWith('.sharepoint.us');
  } catch {
    return false;
  }
}

function colLetter(n: number) {
  let s = '';
  for (let x = n + 1; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

/** SharePoint and OneDrive workbooks through Microsoft Graph, with an app registration (client credentials). */
export class SharePoint {
  private token: { value: string; exp: number } | null = null;

  constructor(private cfg: MicrosoftConfig) {}

  async accessToken() {
    if (this.token && this.token.exp > Date.now() + 60_000) return this.token.value;
    const res = await requestJson<{ access_token: string; expires_in: number }>(
      'Microsoft sign-in',
      `https://login.microsoftonline.com/${encodeURIComponent(this.cfg.tenantId)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: this.cfg.clientId,
          client_secret: this.cfg.clientSecret,
          scope: 'https://graph.microsoft.com/.default',
        }),
      },
    );
    this.token = { value: res.access_token, exp: Date.now() + res.expires_in * 1000 };
    return res.access_token;
  }

  private async headers(extra: Record<string, string> = {}) {
    return { Authorization: `Bearer ${await this.accessToken()}`, ...extra };
  }

  private async json<T>(url: string, init: RequestInit = {}) {
    return requestJson<T>('Microsoft Graph', url, { ...init, headers: await this.headers({ 'Content-Type': 'application/json', ...((init.headers as Record<string, string>) ?? {}) }) });
  }

  async resolve(shareUrl: string): Promise<DriveItem> {
    if (!isSharePointUrl(shareUrl)) throw new IntegrationError('This is not a SharePoint or OneDrive link.', 400);
    const encoded = `u!${Buffer.from(shareUrl).toString('base64url')}`;
    return this.json<DriveItem>(`${GRAPH}/shares/${encoded}/driveItem?$select=id,name,webUrl,parentReference`);
  }

  async download(item: DriveItem): Promise<Buffer> {
    const res = await request('Microsoft Graph', `${GRAPH}/drives/${item.parentReference.driveId}/items/${item.id}/content`, { headers: await this.headers() }, 120_000);
    return Buffer.from(await res.arrayBuffer());
  }

  async worksheetNames(item: DriveItem) {
    const res = await this.json<{ value: Array<{ name: string }> }>(`${GRAPH}/drives/${item.parentReference.driveId}/items/${item.id}/workbook/worksheets?$select=name`);
    return res.value.map((w) => w.name);
  }

  /** Adds worksheets to the workbook in place. Formula-like text is prefixed with ' so Excel keeps it as text. */
  async addTabs(item: DriveItem, writes: TabWrite[]) {
    const base = `${GRAPH}/drives/${item.parentReference.driveId}/items/${item.id}/workbook`;
    for (const w of writes) {
      await this.json(`${base}/worksheets/add`, { method: 'POST', body: JSON.stringify({ name: w.title }) });
      const ws = `${base}/worksheets/${encodeURIComponent(w.title)}`;
      const width = Math.max(1, ...w.grid.map((r) => r.length));
      const values = w.grid.map((r) => Array.from({ length: width }, (_, i) => (FORMULA_PREFIX.test(r[i] ?? '') ? `'${r[i]}` : (r[i] ?? ''))));
      for (let start = 0; start < values.length; start += 2000) {
        const chunk = values.slice(start, start + 2000);
        const address = `A${start + 1}:${colLetter(width - 1)}${start + chunk.length}`;
        await this.json(`${ws}/range(address='${address}')`, { method: 'PATCH', body: JSON.stringify({ values: chunk }) });
      }
      const ops: Array<{ url: string; body: unknown }> = [
        ...w.boldRows.map((r) => ({ url: `${ws}/range(address='A${r + 1}:${colLetter(width - 1)}${r + 1}')/format/font`, body: { bold: true } })),
        ...mergeFills(w.fills).map((f) => ({
          url: `${ws}/range(address='${colLetter(f.c1)}${f.r + 1}:${colLetter(f.c2)}${f.r + 1}')/format/fill`,
          body: { color: `#${FILL_COLORS[f.kind]}` },
        })),
      ];
      for (let i = 0; i < ops.length; i += 20) {
        const batch = ops.slice(i, i + 20).map((op, j) => ({
          id: String(j + 1),
          method: 'PATCH',
          url: op.url.replace(GRAPH, ''),
          headers: { 'Content-Type': 'application/json' },
          body: op.body,
        }));
        const res = await this.json<{ responses: Array<{ status: number; body?: { error?: { message?: string } } }> }>(`${GRAPH}/$batch`, {
          method: 'POST',
          body: JSON.stringify({ requests: batch }),
        });
        const failed = res.responses.find((r) => r.status >= 400);
        if (failed) throw new IntegrationError(`Microsoft Graph could not format the new tab: ${failed.body?.error?.message ?? failed.status}`);
      }
    }
    return item.webUrl ?? null;
  }

  /** Uploads a new file next to the item (used for CSV sources, which cannot hold tabs). */
  async uploadSibling(item: DriveItem, filename: string, content: Buffer) {
    const name = path.basename(filename).replace(/[\\/:*?"<>|#%]/g, '_');
    const res = await requestJson<{ webUrl?: string }>(
      'Microsoft Graph',
      `${GRAPH}/drives/${item.parentReference.driveId}/items/${item.parentReference.id}:/${encodeURIComponent(name)}:/content?@microsoft.graph.conflictBehavior=rename`,
      {
        method: 'PUT',
        headers: await this.headers({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        body: new Uint8Array(content),
      },
      120_000,
    );
    return res.webUrl ?? null;
  }
}

/** Joins horizontally adjacent cells with the same highlight into one range, to keep Graph calls few. */
export function mergeFills(fills: TabWrite['fills']) {
  const sorted = [...fills].sort((a, b) => a.r - b.r || a.c - b.c);
  const out: Array<{ r: number; c1: number; c2: number; kind: TabWrite['fills'][number]['kind'] }> = [];
  for (const f of sorted) {
    const last = out[out.length - 1];
    if (last && last.r === f.r && last.kind === f.kind && last.c2 + 1 === f.c) last.c2 = f.c;
    else out.push({ r: f.r, c1: f.c, c2: f.c, kind: f.kind });
  }
  return out;
}
