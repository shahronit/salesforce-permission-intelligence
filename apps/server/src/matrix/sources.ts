import fs from 'node:fs';
import path from 'node:path';
import { JIRA_KEY, type MatrixSourceKind, type OrgMatrixTabId } from '@spi/shared';
import { config } from '../config.js';
import { newId } from '../db/client.js';
import { GoogleSheets, spreadsheetIdFromUrl } from '../integrations/google.js';
import { IntegrationError } from '../integrations/http.js';
import { SharePoint, isSharePointUrl } from '../integrations/sharepoint.js';
import { getIntegration } from '../integrations/store.js';
import { safeFilename } from '../reports/download.js';
import { readRawTabs } from '../validation/parseUpload.js';
import { applyWriteToGrid, gridToCsv } from './csvWrite.js';
import { appendOrgTabsToBuffer } from './matrixWorkbook.js';
import type { RawTab, TabWrite, WriteResult } from './types.js';
import { workbookWithTabs } from './xlsxWriter.js';

export type SourceRead = { title: string; tabs: RawTab[] };

export type WriteContext = { syncId: string; stem: string; runId?: string; addMissingTabs?: OrgMatrixTabId[] };

export interface MatrixSource {
  read(): Promise<SourceRead>;
  /** Uploads: overwrite the stored file in the same format. Google/SharePoint: add tabs. */
  write(writes: TabWrite[], ctx: WriteContext): Promise<WriteResult>;
}

/** `updated_TICKET_YYYY-MM-DD` when a Jira key is present, otherwise `updated_YYYY-MM-DD`. */
export function updateStem(ticketKey: string | null | undefined, date: string) {
  const ticket = (ticketKey ?? '').trim();
  return ticket && JIRA_KEY.test(ticket) ? `updated_${ticket}_${date}` : `updated_${date}`;
}

export function matrixDir(...parts: string[]) {
  return path.join(config.dataDir, 'matrix', ...parts);
}

const UPLOAD_ID = /^upl_[0-9a-f-]{36}$/;

/** Stores an uploaded matrix file; links refer to it by id. */
export function saveUpload(buf: Buffer, filename: string) {
  const id = newId('upl_');
  const dir = matrixDir('uploads', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `source${path.extname(filename).toLowerCase()}`), buf);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ filename }));
  return id;
}

export function loadUpload(id: string): { buf: Buffer; filename: string } {
  if (!UPLOAD_ID.test(id)) throw new IntegrationError('Unknown upload.', 400);
  const dir = matrixDir('uploads', id);
  const metaFile = path.join(dir, 'meta.json');
  if (!fs.existsSync(metaFile)) throw new IntegrationError('The uploaded file is no longer available. Upload it again.', 410);
  const { filename } = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as { filename: string };
  return { buf: fs.readFileSync(path.join(dir, `source${path.extname(filename).toLowerCase()}`)), filename };
}

/** Replaces the stored upload, keeping the display name (and extension) the caller passes. */
function replaceStoredUpload(id: string, buf: Buffer, displayName: string) {
  const dir = matrixDir('uploads', id);
  const metaFile = path.join(dir, 'meta.json');
  const previous = (JSON.parse(fs.readFileSync(metaFile, 'utf8')) as { filename: string }).filename;
  const oldExt = path.extname(previous).toLowerCase() || '.xlsx';
  const newExt = path.extname(displayName).toLowerCase() || '.xlsx';
  const dest = path.join(dir, `source${newExt}`);
  fs.writeFileSync(dest, buf);
  if (oldExt !== newExt) {
    const old = path.join(dir, `source${oldExt}`);
    if (fs.existsSync(old)) fs.unlinkSync(old);
  }
  fs.writeFileSync(metaFile, JSON.stringify({ filename: displayName }));
}

export function sourceKindForUrl(url: string): MatrixSourceKind {
  if (/^https:\/\/docs\.google\.com\/spreadsheets\//i.test(url)) return 'google';
  if (isSharePointUrl(url)) return 'sharepoint';
  throw new IntegrationError('Paste a Google Sheets link or a SharePoint/OneDrive link, or upload the file.', 400);
}

function google() {
  const cfg = getIntegration('google');
  if (!cfg) throw new IntegrationError('Connect Google first: sign in with Google, or upload a key, under Connections.', 400);
  return new GoogleSheets(cfg);
}

function sharepoint() {
  const cfg = getIntegration('microsoft');
  if (!cfg) throw new IntegrationError('Connect Microsoft first (app registration under Connections).', 400);
  return new SharePoint(cfg);
}

function saveOutput(syncId: string, filename: string, buf: Buffer) {
  const dir = matrixDir('syncs', syncId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, filename);
  fs.writeFileSync(file, buf);
  return file;
}

export function sourceFor(kind: MatrixSourceKind, ref: string): MatrixSource {
  if (kind === 'google') {
    const id = spreadsheetIdFromUrl(ref);
    return {
      read: async () => google().readTabs(id),
      write: async (writes) => ({ tabs: writes.map((w) => w.title), url: await google().addTabs(id, writes), file: null, filename: null }),
    };
  }
  if (kind === 'sharepoint') {
    let cached: Awaited<ReturnType<SharePoint['resolve']>> | null = null;
    let csvTab: RawTab | null = null;
    const item = async () => (cached ??= await sharepoint().resolve(ref));
    return {
      read: async () => {
        const it = await item();
        const ext = path.extname(it.name).toLowerCase();
        if (!['.xlsx', '.xlsm', '.csv'].includes(ext)) throw new IntegrationError(`${it.name} is not an Excel (.xlsx) or CSV file.`, 400);
        const tabs = await readRawTabs(await sharepoint().download(it), it.name);
        if (ext === '.csv') csvTab = tabs[0];
        return { title: it.name, tabs };
      },
      write: async (writes, ctx) => {
        const it = await item();
        if (path.extname(it.name).toLowerCase() === '.csv') {
          const buf = await workbookWithTabs({ original: null, csvTab: csvTab ?? undefined, writes });
          const filename = `${safeFilename(path.basename(it.name, path.extname(it.name)))}_${ctx.stem}.xlsx`;
          const url = await sharepoint().uploadSibling(it, filename, buf);
          return { tabs: writes.map((w) => w.title), url, file: null, filename };
        }
        return { tabs: writes.map((w) => w.title), url: await sharepoint().addTabs(it, writes), file: null, filename: null };
      },
    };
  }
  return {
    read: async () => {
      const { buf, filename } = loadUpload(ref);
      return { title: filename, tabs: await readRawTabs(buf, filename) };
    },
    write: async (writes, ctx) => {
      const { buf, filename } = loadUpload(ref);
      const ext = path.extname(filename).toLowerCase();
      const isCsv = ext === '.csv' || ext === '.txt';
      const tabWrites = writes.filter((w) => w.sourceTab);
      const extraTabs = (ctx.addMissingTabs ?? []).filter((id) => id);
      if (isCsv && extraTabs.length === 0) {
        const tabs = await readRawTabs(buf, filename);
        const w = tabWrites[0];
        const grid = w ? applyWriteToGrid(tabs[0].grid, w) : tabs[0].grid;
        const out = Buffer.from(gridToCsv(grid), 'utf8');
        const name = safeFilename(filename);
        replaceStoredUpload(ref, out, filename);
        return { tabs: tabWrites.map((t) => t.title), url: null, file: saveOutput(ctx.syncId, name, out), filename: name };
      }
      let out = await workbookWithTabs({
        original: isCsv ? null : buf,
        csvTab: isCsv ? (await readRawTabs(buf, filename))[0] : undefined,
        writes: tabWrites,
      });
      let added: string[] = [];
      if (extraTabs.length && ctx.runId) {
        const next = await appendOrgTabsToBuffer(out, ctx.runId, extraTabs);
        out = next.buffer;
        added = next.added;
      }
      const storedName = extraTabs.length && isCsv ? `${path.basename(filename, ext)}.xlsx` : filename;
      replaceStoredUpload(ref, out, storedName);
      const name = safeFilename(storedName);
      return { tabs: [...tabWrites.map((t) => t.title), ...added], url: null, file: saveOutput(ctx.syncId, name, out), filename: name };
    },
  };
}
