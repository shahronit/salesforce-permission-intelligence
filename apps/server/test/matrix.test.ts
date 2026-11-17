import { sheetOrgMismatch } from '@spi/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.SPI_DATA_DIR = `${process.env.SPI_DATA_DIR ?? '.vitest-data'}/matrix-${process.pid}`;
});

import crypto from 'node:crypto';
import fs from 'node:fs';
import ExcelJS from 'exceljs';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { closeDb, getDb, newId, nowIso } from '../src/db/client.js';
import { GoogleSheets } from '../src/integrations/google.js';
import { JiraClient, moverAllowed, stripOrderBy } from '../src/integrations/jira.js';
import { decrypt, encrypt } from '../src/integrations/secrets.js';
import { SharePoint, mergeFills } from '../src/integrations/sharepoint.js';
import { saveIntegration } from '../src/integrations/store.js';
import { runExtraction } from '../src/jobs/extractionJob.js';
import { AccessModel } from '../src/matrix/accessModel.js';
import { compareBlocks } from '../src/matrix/blockLayout.js';
import { pollJiraOnce } from '../src/matrix/poller.js';
import { readSheetOrg } from '../src/matrix/sheetOrg.js';
import { loadUpload, updateStem } from '../src/matrix/sources.js';
import { RUN_POLL_MS } from '../src/matrix/syncJob.js';
import { buildUpdate } from '../src/matrix/writeback.js';
import { sheetFromGrid } from '../src/validation/parseUpload.js';
import { uniqueTabTitle } from '../src/matrix/types.js';
import { detectFlagStyle, detectCrudStyle, formatCrud, formatFlag, parseCrud, parseFls } from '../src/matrix/values.js';

type FetchCall = { url: string; init: RequestInit };

function mockFetch(handler: (url: string, init: RequestInit) => unknown) {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      const body = handler(String(url), init);
      if (body instanceof Response) return body;
      return new Response(JSON.stringify(body ?? {}), { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );
  return calls;
}

const JIRA = { baseUrl: 'https://acme.atlassian.net', authType: 'cloud' as const, email: 'bot@acme.test', token: 'jira-token-abcd1234', pollMinutes: 5 };

function issue(key: string, histories: Array<{ minutesAgo: number; to: string; by: string }>) {
  return {
    key,
    fields: { summary: `Summary of ${key}` },
    changelog: {
      total: histories.length,
      histories: histories.map((h) => ({
        created: new Date(Date.now() - h.minutesAgo * 60_000).toISOString(),
        author: { displayName: h.by, emailAddress: `${h.by.toLowerCase().replace(/\s+/g, '.')}@acme.test`, accountId: `acc-${h.by}` },
        items: [{ field: 'status', toString: h.to }],
      })),
    },
  };
}

describe('security matrix sync', () => {
  let app: FastifyInstance;
  let cookie: string;
  let csrf: string;
  let runId: string;
  let envId: string;

  beforeAll(async () => {
    fs.rmSync(config.dataDir, { recursive: true, force: true });
    fs.mkdirSync(config.dataDir, { recursive: true });
    envId = newId('env_');
    getDb().prepare('INSERT INTO environments(id,alias,label,status,created_at) VALUES(?,?,?,?,?)').run(envId, 'fixtureSandbox', 'Sandbox', 'Unknown', nowIso());
    runId = newId('run_');
    const cfg = {
      environmentIds: [envId],
      personaMode: 'both',
      categories: ['permission_sets', 'profiles', 'permission_set_groups', 'user_assignments', 'object_permissions', 'roles_public_groups'],
      includeUnassignedPermissionSets: true,
      includeInactiveUsers: true,
      includeDataDictionary: false,
      runValidation: false,
      compareEnvironments: false,
      generateEffectiveAccess: false,
      outputFormat: 'xlsx',
      zipCsv: false,
      sampleRecordAccessChecks: false,
    };
    getDb()
      .prepare('INSERT INTO runs(id,environment_id,status,config_json,initiator,created_at,name) VALUES(?,?,?,?,?,?,?)')
      .run(runId, envId, 'Queued', JSON.stringify(cfg), 'test', nowIso(), 'Matrix baseline');
    await runExtraction(runId);
    RUN_POLL_MS.value = 50;
    app = await createApp();
    const res = await app.inject({ method: 'GET', url: '/api/auth/status' });
    csrf = res.json().csrfToken;
    const setCookie = res.headers['set-cookie'];
    cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0];
  }, 60_000);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await app?.close();
    closeDb();
    fs.rmSync(config.dataDir, { recursive: true, force: true });
  });

  const post = (url: string, payload?: unknown) => app.inject({ method: 'POST', url, headers: { cookie, 'x-spi-csrf': csrf }, payload: payload as object });
  const get = (url: string) => app.inject({ method: 'GET', url, headers: { cookie } });
  const uploadMatrix = (buf: Buffer, filename: string) =>
    app.inject({
      method: 'POST',
      url: '/api/matrix/preview/upload',
      headers: { cookie, 'x-spi-csrf': csrf, 'content-type': 'application/octet-stream', 'x-spi-filename': encodeURIComponent(filename) },
      payload: buf,
    });
  async function waitForSync(id: string) {
    for (let i = 0; i < 400; i++) {
      const s = (await get(`/api/matrix/syncs/${id}`)).json();
      if (s.status === 'Completed' || s.status === 'Failed') return s;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('sync did not finish');
  }

  it('reads and writes access codes in the spelling a column already uses', () => {
    expect(parseCrud('CRED')).toMatchObject({ create: true, read: true, edit: true, delete: true, view_all: false });
    expect(parseCrud('crud va ma')).toMatchObject({ edit: true, view_all: true, modify_all: true });
    expect(parseCrud('Read, Edit')).toMatchObject({ create: false, read: true, edit: true });
    expect(parseCrud('-')).toMatchObject({ read: false });
    expect(parseCrud('ZZ')).toBeNull();
    expect(formatCrud({ create: true, read: true, edit: true, delete: false, view_all: true }, detectCrudStyle(['CRUD', 'R']))).toBe('CRU VA');
    expect(formatCrud({ read: false }, detectCrudStyle(['CRED', '-']))).toBe('-');
    expect(parseFls('RW')).toEqual({ read: true, edit: true });
    expect(parseFls('Read Only')).toEqual({ read: true, edit: false });
    expect(formatFlag(true, detectFlagStyle(['Yes', 'No']))).toBe('Yes');
    expect(formatFlag(false, detectFlagStyle(['x', '']))).toBe('');
    expect(uniqueTabTitle('Updated SEC-1 2026-10-29', ['Updated SEC-1 2026-10-29'])).toBe('Updated SEC-1 2026-10-29 (2)');
    expect(uniqueTabTitle('A very long tab name that is well over the limit', []).length).toBeLessThanOrEqual(31);
    expect(updateStem('SEC-1', '2026-10-30')).toBe('updated_SEC-1_2026-10-30');
    expect(updateStem('', '2026-10-30')).toBe('updated_2026-10-30');
    expect(updateStem(null, '2026-10-30')).toBe('updated_2026-10-30');
    expect(readSheetOrg([{ grid: [['Org ID', '00D000000000001AAA'], ['Org', 'SPI Fixture Org (Sandbox)']] }])).toEqual({
      orgIds: ['00D000000000001'],
      orgNames: ['SPI Fixture Org'],
    });
    expect(
      sheetOrgMismatch({ orgIds: ['00D000000000999AAA'], orgNames: ['Other Org'] }, { verified_org_id: '00D000000000001AAA', org_name: 'SPI Fixture Org', label: 'Sandbox' }),
    ).toMatch(/Results may be affected because the org and the sheet are different/);
    expect(sheetOrgMismatch({ orgIds: ['00D000000000001AAA'], orgNames: [] }, { verified_org_id: '00D000000000001AAA', org_name: 'SPI Fixture Org' })).toBeNull();
  });

  it('stores integration secrets encrypted and never returns them', async () => {
    expect(decrypt(encrypt('hello'))).toBe('hello');
    const saved = await app.inject({ method: 'PUT', url: '/api/integrations/jira', headers: { cookie, 'x-spi-csrf': csrf }, payload: JIRA });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ configured: true, baseUrl: JIRA.baseUrl, tokenHint: '••••1234' });
    const listed = await get('/api/integrations');
    expect(listed.body).not.toContain(JIRA.token);
    const stored = getDb().prepare("SELECT value FROM settings WHERE key LIKE 'secret:%'").all() as Array<{ value: string }>;
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.map((s) => s.value).join()).not.toContain(JIRA.token);

    // Editing other fields keeps the saved token.
    const { token: _t, ...noToken } = JIRA;
    const edited = await app.inject({ method: 'PUT', url: '/api/integrations/jira', headers: { cookie, 'x-spi-csrf': csrf }, payload: { ...noToken, pollMinutes: 10 } });
    expect(edited.json()).toMatchObject({ pollMinutes: 10, tokenHint: '••••1234' });

    const calls = mockFetch((url) => (url.endsWith('/rest/api/3/myself') ? { displayName: 'Release Bot' } : new Response('no', { status: 404 })));
    const test = await post('/api/integrations/jira/test');
    expect(test.json()).toMatchObject({ ok: true, message: expect.stringContaining('Release Bot') });
    expect(String((calls[0].init.headers as Record<string, string>).Authorization)).toMatch(/^Basic /);
    expect(test.body).not.toContain(JIRA.token);
    expect((await app.inject({ method: 'PUT', url: '/api/integrations/jira', headers: { cookie }, payload: JIRA })).statusCode).toBe(403);
  });

  it('finds tickets moved into the trigger status from the changelog', async () => {
    const calls = mockFetch(() => ({
      issues: [
        issue('SEC-1', [
          { minutesAgo: 30, to: 'In Progress', by: 'Dana Dev' },
          { minutesAgo: 3, to: 'Ready for QA', by: 'Dana Dev' },
        ]),
        issue('SEC-2', [{ minutesAgo: 600, to: 'Ready for QA', by: 'Sam Architect' }]),
      ],
      isLast: true,
    }));
    const found = await new JiraClient(JIRA).findTransitions('project = SEC ORDER BY created DESC', 'Ready for QA', new Date(Date.now() - 10 * 60_000));
    expect(found).toEqual([expect.objectContaining({ key: 'SEC-1', movedBy: 'Dana Dev', movedByEmail: 'dana.dev@acme.test', summary: 'Summary of SEC-1' })]);
    const body = JSON.parse(String(calls[0].init.body));
    expect(calls[0].url).toBe('https://acme.atlassian.net/rest/api/3/search/jql');
    expect(body.jql).toMatch(/^\(project = SEC\) AND status CHANGED TO "Ready for QA" AFTER "-\d+m"$/);
    expect(stripOrderBy('a = 1 order by b')).toBe('a = 1');
    expect(moverAllowed(found[0], ['DANA.DEV@acme.test'])).toBe(true);
    expect(moverAllowed(found[0], ['someone@acme.test'])).toBe(false);
  });

  it('syncs a matrix workbook: updates the original file in place and keeps its name', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Read Me').addRow(['Security matrix for the sales team']);
    const ws = wb.addWorksheet('Object Matrix');
    ws.addRow(['Object', 'Sales_Base', 'Sales_Manager_Plus']);
    ws.addRow(['Account', 'CRE', 'CRED']);
    ws.addRow(['Contact', 'R', '']);
    ws.getColumn(1).width = 30;
    const source = Buffer.from(await wb.xlsx.writeBuffer());

    const pre = await uploadMatrix(source, 'Sales matrix.xlsx');
    expect(pre.statusCode).toBe(200);
    const preview = pre.json();
    expect(preview.sourceKind).toBe('upload_xlsx');
    const tab = preview.sheets.find((s: { name: string }) => s.name === 'Object Matrix');
    expect(tab.wide).toMatchObject({ accessType: 'object_permissions', itemColumn: 'Object', subjectColumns: ['Sales_Base', 'Sales_Manager_Plus'] });

    const linkBody = {
      name: 'Sales matrix',
      sourceKind: preview.sourceKind,
      sourceRef: preview.sourceRef,
      sourceTitle: preview.title,
      environmentId: envId,
      scopeFromRunId: runId,
      jiraJql: 'project = SEC',
      triggerStatus: 'Ready for QA',
      addMissingRows: true,
      sheets: [
        { layout: 'long', sheetName: 'Read Me', include: false, accessType: 'object_permissions', subjectType: 'profile', mapping: {} },
        { layout: 'wide', sheetName: 'Object Matrix', include: true, accessType: 'object_permissions', subjectType: 'permission_set', itemColumn: 'Object', subjectColumns: ['Sales_Base', 'Sales_Manager_Plus'], addMissingRows: true },
      ],
    };
    const bad = await post('/api/matrix/links', { ...linkBody, sheets: [{ ...linkBody.sheets[1], itemColumn: 'Nope' }] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('Column "Nope" is not in the sheet');
    const created = await post('/api/matrix/links', linkBody);
    expect(created.statusCode).toBe(200);
    const link = created.json();
    expect(link).toMatchObject({ name: 'Sales matrix', sourceRef: preview.sourceRef, sourceTitle: 'Sales matrix.xlsx', scopeFromRunId: runId });

    const linkedSource = await get(`/api/matrix/links/${link.id}/source`);
    expect(linkedSource.statusCode).toBe(200);
    expect(linkedSource.json()).toMatchObject({ sourceKind: 'upload_xlsx', sourceRef: preview.sourceRef, title: 'Sales matrix.xlsx' });
    const renamed = await app.inject({
      method: 'PUT',
      url: `/api/matrix/links/${link.id}`,
      headers: { cookie, 'x-spi-csrf': csrf },
      payload: { ...linkBody, name: 'Sales matrix v2' },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: 'Sales matrix v2', sourceRef: preview.sourceRef, addMissingRows: true });
    expect((await get(`/api/matrix/links/${link.id}`)).json().name).toBe('Sales matrix v2');

    const started = await post(`/api/matrix/links/${link.id}/run`, { ticketKey: 'sec-1' });
    expect(started.statusCode).toBe(200);
    const sync = await waitForSync(started.json().id);
    expect(sync.error ?? null).toBeNull();
    expect(sync).toMatchObject({ status: 'Completed', ticket_key: 'SEC-1', trigger: 'manual' });
    expect(sync.run_id).not.toBe(runId);
    expect(getDb().prepare('SELECT initiator, status FROM runs WHERE id = ?').get(sync.run_id)).toMatchObject({ initiator: 'jira:SEC-1', status: expect.stringMatching(/^Completed/) });
    expect(sync.output).toMatchObject({ changed: 2, added: 1, filename: 'Sales matrix.xlsx' });
    expect(sync.output.file).toBeUndefined();
    expect(sync.summary.byResult).toMatchObject({ Match: 2, Mismatch: 1, 'Missing in org': 1, 'Extra in org': 1 });

    const dl = await get(`/api/matrix/syncs/${sync.id}/download`);
    expect(dl.statusCode).toBe(200);
    const out = new ExcelJS.Workbook();
    await out.xlsx.load(dl.rawPayload as unknown as ArrayBuffer);
    expect(out.worksheets.map((w) => w.name)).toEqual(['Read Me', 'Object Matrix']);

    const original = out.getWorksheet('Object Matrix')!;
    expect(original.getCell('A1').text).toBe('Object');
    expect(original.getColumn(1).width).toBe(30);
    expect(original.getRow(1).values).toEqual([undefined, 'Object', 'Sales_Base', 'Sales_Manager_Plus']);
    expect(original.getCell('B2').text).toBe('CRE');
    expect(original.getCell('C2').text).toBe('CRED VA');
    expect((original.getCell('C2').fill as ExcelJS.FillPattern).fgColor?.argb).toBe('FF87CEEB');
    expect(original.getCell('B3').text).toBe('');
    expect((original.getCell('B3').fill as ExcelJS.FillPattern).fgColor?.argb).toBe('FF87CEEB');
    expect(original.getCell('A4').text).toBe('Opportunity');
    expect(original.getCell('B4').text).toMatch(/R/);
    expect((original.getCell('A4').fill as ExcelJS.FillPattern).fgColor?.argb).toBe('FF87CEEB');
    expect(out.getWorksheet('Read Me')!.getCell('A1').text).toBe('Security matrix for the sales team');

    const stored = loadUpload(preview.sourceRef);
    expect(stored.filename).toBe('Sales matrix.xlsx');
    const storedWb = new ExcelJS.Workbook();
    await storedWb.xlsx.load(stored.buf as unknown as ArrayBuffer);
    expect(storedWb.worksheets.map((w) => w.name)).toEqual(['Read Me', 'Object Matrix']);
    expect(storedWb.getWorksheet('Object Matrix')!.getCell('C2').text).toBe('CRED VA');
    expect(storedWb.getWorksheet('Object Matrix')!.getCell('A4').text).toBe('Opportunity');

    // The check behind the sync is visible on the Validate page.
    const v = await get(`/api/validations/${sync.validation_id}`);
    expect(v.json().validation).toMatchObject({ status: 'Completed', run_id: sync.run_id });

    // A Jira move of a ticket queues one sync, however often it is polled.
    saveIntegration('jira', JIRA);
    const moved = issue('SEC-7', [{ minutesAgo: 1, to: 'Ready for QA', by: 'Dana Dev' }]);
    mockFetch(() => ({ issues: [moved], isLast: true }));
    const first = await pollJiraOnce({ startSyncs: false });
    expect(first).toMatchObject({ checkedLinks: 1, found: 1, errors: [] });
    expect(first.queued).toHaveLength(1);
    const again = await pollJiraOnce({ startSyncs: false });
    expect(again).toMatchObject({ found: 1, queued: [] });
    const queued = getDb().prepare('SELECT trigger, ticket_key, moved_by, status FROM matrix_syncs WHERE id = ?').get(first.queued[0]);
    expect(queued).toMatchObject({ trigger: 'jira', ticket_key: 'SEC-7', moved_by: 'Dana Dev', status: 'Queued' });

    getDb().prepare('UPDATE matrix_links SET allowed_movers_json = ? WHERE id = ?').run(JSON.stringify(['architect@acme.test']), link.id);
    mockFetch(() => ({ issues: [issue('SEC-8', [{ minutesAgo: 1, to: 'Ready for QA', by: 'Dana Dev' }])], isLast: true }));
    expect(await pollJiraOnce({ startSyncs: false })).toMatchObject({ found: 0, queued: [] });

    // Deleting the link removes its syncs and the stored upload.
    expect((await app.inject({ method: 'DELETE', url: `/api/matrix/links/${link.id}`, headers: { cookie, 'x-spi-csrf': csrf } })).statusCode).toBe(200);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM matrix_syncs WHERE link_id = ?').get(link.id)).toEqual({ n: 0 });
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM validations WHERE id = ?').get(sync.validation_id)).toEqual({ n: 0 });
    expect((await get(`/api/matrix/syncs/${sync.id}/download`)).statusCode).toBe(404);
  }, 60_000);

  it('updates a list-layout CSV against an existing run and checks roles', async () => {
    const csvText = ['Username,Role', 'sales.rep@example.test,Sales Representative', 'sales.mgr@example.test,Sales Representative'].join('\r\n');
    const pre = (await uploadMatrix(Buffer.from(csvText), 'roles.csv')).json();
    expect(pre.sheets[0].detected).toMatchObject({ accessType: 'user_role', subjectType: 'user' });
    const link = (
      await post('/api/matrix/links', {
        name: 'Roles',
        sourceKind: pre.sourceKind,
        sourceRef: pre.sourceRef,
        environmentId: envId,
        addMissingRows: true,
        sheets: [{ layout: 'long', sheetName: pre.sheets[0].name, include: true, accessType: 'user_role', subjectType: 'user', mapping: pre.sheets[0].detected.mapping, addMissingRows: true }],
      })
    ).json();
    expect(link.scopeSummary).toBe('Whole org');
    const id = (await post(`/api/matrix/links/${link.id}/run`, { ticketKey: 'SEC-9', runId })).json().id;
    const sync = await waitForSync(id);
    expect(sync).toMatchObject({ status: 'Completed', run_id: runId });
    expect(sync.summary.byResult).toMatchObject({ Match: 1, 'Missing in org': 1, 'Extra in org': 1 });

    const dl = await get(`/api/matrix/syncs/${id}/download`);
    expect(dl.statusCode).toBe(200);
    expect(String(dl.headers['content-type'])).toMatch(/csv/);
    expect(String(dl.headers['content-disposition'])).toContain('roles.csv');
    const csvOut = Buffer.from(dl.rawPayload as Buffer).toString('utf8');
    expect(csvOut).toMatch(/sales\.mgr@example\.test,Sales Manager/);
    const stored = loadUpload(pre.sourceRef);
    expect(stored.filename).toBe('roles.csv');
    expect(stored.buf.toString('utf8')).toMatch(/sales\.mgr@example\.test,Sales Manager/);

    expect((await post(`/api/matrix/links/${link.id}/run`, { ticketKey: 'not a key' })).statusCode).toBe(400);
    expect((await post(`/api/matrix/links/${link.id}/run`, { ticketKey: 'SEC-10', runId: 'run_missing' })).statusCode).toBe(400);
  }, 60_000);

  it('names the download copy without a ticket on a manual run and still overwrites the upload', async () => {
    const csvText = ['Username,Role', 'sales.rep@example.test,Sales Representative'].join('\r\n');
    const pre = (await uploadMatrix(Buffer.from(csvText), 'roles-manual.csv')).json();
    const link = (
      await post('/api/matrix/links', {
        name: 'Roles manual',
        sourceKind: pre.sourceKind,
        sourceRef: pre.sourceRef,
        environmentId: envId,
        sheets: [{ layout: 'long', sheetName: pre.sheets[0].name, include: true, accessType: 'user_role', subjectType: 'user', mapping: pre.sheets[0].detected.mapping }],
      })
    ).json();

    const started = await post(`/api/matrix/links/${link.id}/run`, { runId });
    expect(started.statusCode).toBe(200);
    const sync = await waitForSync(started.json().id);
    expect(sync.error ?? null).toBeNull();
    expect(sync).toMatchObject({ status: 'Completed', ticket_key: '', trigger: 'manual', run_id: runId });
    expect(sync.output.filename).toBe('roles-manual.csv');

    const dl = await get(`/api/matrix/syncs/${sync.id}/download`);
    expect(String(dl.headers['content-type'])).toMatch(/csv/);
    const csvOut = Buffer.from(dl.rawPayload as Buffer).toString('utf8');
    expect(csvOut).toMatch(/Username,Role/);
    expect(csvOut).toMatch(/sales\.rep@example\.test,Sales Representative/);
    expect(csvOut).not.toMatch(/Change log/);

    const stored = loadUpload(pre.sourceRef);
    expect(stored.filename).toBe('roles-manual.csv');

    const withTicket = await post(`/api/matrix/links/${link.id}/run`, { ticketKey: 'SEC-1', runId });
    expect(withTicket.statusCode).toBe(200);
    const ticketed = await waitForSync(withTicket.json().id);
    expect(ticketed.error ?? null).toBeNull();
    expect(ticketed.output.filename).toBe('roles-manual.csv');
  }, 60_000);

  it('lists every worksheet of an uploaded workbook, including hidden and empty tabs', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('About').addRow(['Notes']);
    const hidden = wb.addWorksheet('Field Access');
    hidden.state = 'hidden';
    hidden.addRow(['Object', 'Field', 'Sales_Base']);
    hidden.addRow(['Account', 'Name', 'R']);
    wb.addWorksheet('Cover');
    const obj = wb.addWorksheet('Object Level Access');
    obj.getCell(1, 1).value = 'Persona';
    obj.getCell(1, 2).value = 'Sales Rep';
    obj.getRow(5).values = [undefined, 'Object', 'C', 'R', 'U', 'D'];
    obj.getRow(6).values = [undefined, 'Account', 'Y', 'Y', 'Y', 'N'];
    const pre = await uploadMatrix(Buffer.from(await wb.xlsx.writeBuffer()), 'CRM Grooming.xlsx');
    expect(pre.statusCode).toBe(200);
    expect(pre.json().sheets.map((s: { name: string }) => s.name)).toEqual(['About', 'Field Access', 'Cover', 'Object Level Access']);
    expect(pre.json().sheets.find((s: { name: string }) => s.name === 'Object Level Access').blocks).toMatchObject({ blockCount: 1 });
    expect(pre.json().sheets.find((s: { name: string }) => s.name === 'Cover').rowCount).toBe(0);
  });

  it('detects a long object list and a wide matrix under a title row', async () => {
    const wb = new ExcelJS.Workbook();
    const list = wb.addWorksheet('Profile Object Permissions');
    list.addRow(['Profile Name', 'Object', 'Create', 'Read', 'Edit', 'Delete', 'View All Records', 'Modify All Records']);
    list.addRow(['Standard User', 'Account', 'TRUE', 'TRUE', 'TRUE', 'FALSE', 'FALSE', 'FALSE']);
    const matrix = wb.addWorksheet('Object Matrix');
    matrix.addRow(['Security matrix for sales']);
    matrix.addRow(['Object', 'Sales_Base']);
    matrix.addRow(['Account', 'CRE']);
    const fls = wb.addWorksheet('Field Access');
    fls.addRow(['Object', 'Field', 'Sales_Base']);
    fls.addRow(['Account', 'Name', 'R']);
    const pre = (await uploadMatrix(Buffer.from(await wb.xlsx.writeBuffer()), 'detect-gaps.xlsx')).json();
    expect(pre.sheets.find((s: { name: string }) => s.name === 'Profile Object Permissions')).toMatchObject({
      blocks: null,
      detected: { accessType: 'object_permissions', subjectType: 'profile' },
    });
    expect(pre.sheets.find((s: { name: string }) => s.name === 'Object Matrix').wide).toMatchObject({
      accessType: 'object_permissions',
      itemColumn: 'Object',
      subjectColumns: ['Sales_Base'],
    });
    expect(pre.sheets.find((s: { name: string }) => s.name === 'Field Access').wide).toMatchObject({
      accessType: 'field_permissions',
      itemColumn: 'Field',
      objectColumn: 'Object',
    });
  });

  it('warns when the sheet is for a different org than the connected one, and still saves the link', async () => {
    const env = getDb().prepare('SELECT verified_org_id, org_name FROM environments WHERE id = ?').get(envId) as { verified_org_id: string | null; org_name: string | null };
    expect(env.verified_org_id).toBe('00D000000000001AAA');

    async function makeLink(orgId: string, orgName: string, filename: string) {
      const wb = new ExcelJS.Workbook();
      const about = wb.addWorksheet('About');
      about.addRow(['Org ID', orgId]);
      about.addRow(['Org', orgName]);
      const matrix = wb.addWorksheet('Object Matrix');
      matrix.addRow(['Object', 'Sales_Base']);
      matrix.addRow(['Account', 'CRE']);
      const pre = (await uploadMatrix(Buffer.from(await wb.xlsx.writeBuffer()), filename)).json();
      const created = await post('/api/matrix/links', {
        name: filename.replace(/\.xlsx$/i, ''),
        sourceKind: pre.sourceKind,
        sourceRef: pre.sourceRef,
        environmentId: envId,
        app: {
          definitionId: '06m000000000001AAA',
          applicationId: '02u000000000001AAA',
          developerName: 'Sales_Console',
          label: 'Sales Console',
          objectApiNames: ['Account'],
          tabNames: ['standard-Account'],
        },
        sheets: [
          { layout: 'long', sheetName: 'About', include: false, accessType: 'object_permissions', subjectType: 'profile', mapping: {} },
          { layout: 'wide', sheetName: 'Object Matrix', include: true, accessType: 'object_permissions', subjectType: 'permission_set', itemColumn: 'Object', subjectColumns: ['Sales_Base'] },
        ],
      });
      return { pre, created };
    }

    const other = await makeLink('00D000000000999AAA', 'Other Company UAT', 'other-org.xlsx');
    expect(other.pre.sheetOrg).toMatchObject({ orgIds: ['00D000000000999'], orgNames: ['Other Company UAT'] });
    expect(other.created.statusCode).toBe(200);
    expect(other.created.json().scopeSummary).toContain('Sales Console');
    expect(other.created.json().orgWarning).toMatch(/Results may be affected because the org and the sheet are different/);

    const same = await makeLink('00D000000000001AAA', 'SPI Fixture Org', 'same-org.xlsx');
    expect(same.created.statusCode).toBe(200);
    expect(same.created.json().orgWarning).toBeNull();
  }, 60_000);

  it('adds Google Sheets tabs as plain text and SharePoint tabs with formulas neutralized', async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const google = new GoogleSheets({
      serviceAccountJson: JSON.stringify({ client_email: 'matrix@proj.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }),
      clientEmail: 'matrix@proj.iam.gserviceaccount.com',
    });
    const write = { title: 'Updated SEC-1 2026-10-29', sourceTab: 'Matrix', rowOffset: 3, sourceRowCount: 2, grid: [['note'], [], [], ['=cmd()', 'x']], fills: [{ r: 3, c: 0, kind: 'changed' as const }], boldRows: [0] };
    const log = { title: 'Change log SEC-1', sourceTab: null, rowOffset: 0, sourceRowCount: 0, grid: [['note'], ['=evil()']], fills: [], boldRows: [0] };
    const gcalls = mockFetch((url) => {
      if (url.includes('oauth2')) return { access_token: 'g-token', expires_in: 3600 };
      if (url.includes('fields=properties.title')) return { properties: { title: 'Matrix book' }, sheets: [{ properties: { sheetId: 7, title: 'Matrix' } }] };
      if (url.endsWith(':batchUpdate')) return { replies: [{ addSheet: { properties: { sheetId: 43 } }, duplicateSheet: { properties: { sheetId: 42 } } }] };
      return {};
    });
    const url = await google.addTabs('1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789', [write, log]);
    expect(url).toContain('1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789');
    // The matrix tab is a duplicate of the source tab (keeping its formatting), with the note rows inserted on top.
    const updates = gcalls.filter((c) => c.url.endsWith(':batchUpdate')).map((c) => JSON.parse(String(c.init.body)).requests);
    expect(updates[0]).toEqual([{ duplicateSheet: { sourceSheetId: 7, newSheetName: 'Updated SEC-1 2026-10-29', insertSheetIndex: 10000 } }]);
    expect(updates[1][0]).toEqual({ insertDimension: { range: { sheetId: 42, dimension: 'ROWS', startIndex: 0, endIndex: 3 }, inheritFromBefore: false } });
    const values = JSON.parse(String(gcalls.find((c) => c.url.endsWith('values:batchUpdate'))!.init.body));
    expect(values.valueInputOption).toBe('RAW');
    expect(values.data.map((d: { range: string; values: string[][] }) => [d.range, d.values])).toEqual([
      ["'Updated SEC-1 2026-10-29'!A1:A1", [['note']]],
      ["'Updated SEC-1 2026-10-29'!A4", [['=cmd()']]],
    ]);
    // Tabs without a source (the change log) are added and filled as plain text.
    const put = gcalls.find((c) => c.init.method === 'PUT')!;
    expect(put.url).toContain('valueInputOption=RAW');
    expect(JSON.parse(String(put.init.body)).values[1][0]).toBe('=evil()');
    expect(JSON.stringify(updates)).toContain('"title":"Change log SEC-1"');
    const assertion = new URLSearchParams(String(gcalls[0].init.body)).get('assertion')!;
    expect(JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString())).toMatchObject({ iss: 'matrix@proj.iam.gserviceaccount.com' });

    const sp = new SharePoint({ tenantId: 't', clientId: 'c', clientSecret: 's' });
    const scalls = mockFetch((u) => {
      if (u.includes('login.microsoftonline.com')) return { access_token: 'm-token', expires_in: 3600 };
      if (u.endsWith('/$batch')) return { responses: [{ status: 200 }] };
      return {};
    });
    await sp.addTabs({ id: 'item', name: 'm.xlsx', parentReference: { driveId: 'drive', id: 'parent' } }, [write]);
    const patch = scalls.find((c) => c.init.method === 'PATCH')!;
    expect(decodeURIComponent(patch.url)).toContain("range(address='A1:B4')");
    expect(JSON.parse(String(patch.init.body)).values[3][0]).toBe("'=cmd()");
    expect(mergeFills([{ r: 1, c: 0, kind: 'changed' }, { r: 1, c: 1, kind: 'changed' }, { r: 1, c: 3, kind: 'changed' }])).toEqual([
      { r: 1, c1: 0, c2: 1, kind: 'changed' },
      { r: 1, c1: 3, c2: 3, kind: 'changed' },
    ]);
  });

  it('writes unmatched and missing cells back only for the persona that matches the run', () => {
    const orig = getDb().prepare('SELECT name, config_json FROM runs WHERE id = ?').get(runId) as { name: string; config_json: string };
    const user = getDb()
      .prepare('SELECT id, name, username FROM sf_users WHERE run_id = ? AND title = ?')
      .get(runId, 'Account Executive') as { id: string; name: string; username: string };
    const cfg = JSON.parse(orig.config_json) as Record<string, unknown>;
    cfg.scope = {
      orgId: null,
      userIds: [user.id],
      users: [{ id: user.id, name: user.name, username: user.username }],
      permissionSetIds: ['0PS000000000001AAA'],
      permissionSetNames: ['Sales_Base'],
      profileNames: [],
    };
    getDb().prepare('UPDATE runs SET name = ?, config_json = ? WHERE id = ?').run('User persona - Account Executive', JSON.stringify(cfg), runId);
    try {
      const grid = [
        ['Persona', 'Account Executive', '', '', '', 'Sales Manager', '', '', ''],
        ['Object', 'C', 'R', 'U', 'D', 'C', 'R', 'U', 'D'],
        ['Account', 'N', 'N', 'N', 'N', 'Y', 'Y', 'Y', 'Y'],
      ];
      const raw = { name: 'Object Level Access', grid };
      const blockCfg = {
        layout: 'blocks' as const,
        sheetName: 'Object Level Access',
        include: true,
        subjectType: 'persona' as const,
        subjectRow: 1,
        rowMap: {},
        addMissingRows: true,
      };
      const out = compareBlocks(new AccessModel(runId), raw, blockCfg);
      expect(out.results.some((r) => r.subject === 'Sales Manager')).toBe(false);
      expect(out.edits.some((e) => e.kind === 'changed' && e.value === 'Y' && e.c >= 1 && e.c <= 4)).toBe(true);
      expect(out.edits.some((e) => e.c >= 5)).toBe(false);
      expect(out.appended.some((row) => row.cells[1] === 'Opportunity' || row.cells[0] === 'Opportunity' || row.cells.includes('Opportunity'))).toBe(true);

      const parsed = sheetFromGrid(raw.name, raw.grid)!;
      const plan = buildUpdate({
        tabs: [{ raw, parsed, cfg: blockCfg }],
        rows: [],
        inPlace: true,
        meta: {
          ticketKey: 'SEC-P',
          ticketSummary: null,
          movedBy: null,
          triggerStatus: 'Ready for QA',
          trigger: 'manual',
          transitionedAt: '2026-11-02T12:00:00Z',
          orgName: 'SPI Fixture Org',
          environmentLabel: 'Sandbox',
          orgId: '00D000000000001AAA',
          runName: 'User persona - Account Executive',
          runId,
        },
        existingTitles: [raw.name],
        blocks: new Map([[raw.name, out]]),
      });
      expect(plan.changed).toBeGreaterThan(0);
      expect(plan.added).toBeGreaterThan(0);
      const written = plan.writes.find((w) => w.sourceTab === raw.name)!;
      expect(written.grid[2][5]).toBe('Y');
      expect(written.grid[2][6]).toBe('Y');
      expect(written.fills.some((f) => (f.kind === 'changed' || f.kind === 'added') && f.c >= 1 && f.c <= 4)).toBe(true);
      expect(written.fills.some((f) => f.c >= 5 && f.kind === 'changed')).toBe(false);
    } finally {
      getDb().prepare('UPDATE runs SET name = ?, config_json = ? WHERE id = ?').run(orig.name, orig.config_json, runId);
    }
  });

  it('updates a persona column in a wide matrix and leaves other persona columns unchanged', async () => {
    const orig = getDb().prepare('SELECT name, config_json FROM runs WHERE id = ?').get(runId) as { name: string; config_json: string };
    const user = getDb()
      .prepare('SELECT id, name, username FROM sf_users WHERE run_id = ? AND title = ?')
      .get(runId, 'Account Executive') as { id: string; name: string; username: string };
    const cfg = JSON.parse(orig.config_json) as Record<string, unknown>;
    cfg.scope = {
      orgId: null,
      userIds: [user.id],
      users: [{ id: user.id, name: user.name, username: user.username }],
      permissionSetIds: ['0PS000000000001AAA'],
      permissionSetNames: ['Sales_Base'],
      profileNames: [],
    };
    getDb().prepare('UPDATE runs SET name = ?, config_json = ? WHERE id = ?').run('User persona - Account Executive', JSON.stringify(cfg), runId);
    try {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Personas');
      ws.addRow(['Object', 'Account Executive', 'Sales Manager']);
      ws.addRow(['Account', 'CRE', 'CRED']);
      ws.addRow(['Contact', 'R', 'CRED']);
      const pre = await uploadMatrix(Buffer.from(await wb.xlsx.writeBuffer()), 'persona-matrix.xlsx');
      expect(pre.statusCode).toBe(200);
      const preview = pre.json();
      const created = await post('/api/matrix/links', {
        name: 'Persona matrix',
        sourceKind: preview.sourceKind,
        sourceRef: preview.sourceRef,
        environmentId: envId,
        scopeFromRunId: runId,
        addMissingRows: true,
        sheets: [
          {
            layout: 'wide',
            sheetName: 'Personas',
            include: true,
            accessType: 'object_permissions',
            subjectType: 'persona',
            itemColumn: 'Object',
            subjectColumns: ['Account Executive', 'Sales Manager'],
            addMissingRows: true,
          },
        ],
      });
      expect(created.statusCode).toBe(200);
      const started = await post(`/api/matrix/links/${created.json().id}/run`, { ticketKey: 'SEC-19', runId });
      expect(started.statusCode).toBe(200);
      const sync = await waitForSync(started.json().id);
      expect(sync.error ?? null).toBeNull();
      expect(sync.status).toBe('Completed');
      expect(sync.output.changed).toBeGreaterThan(0);
      expect(sync.output.added).toBeGreaterThan(0);

      const dl = await get(`/api/matrix/syncs/${sync.id}/download`);
      const out = new ExcelJS.Workbook();
      await out.xlsx.load(dl.rawPayload as unknown as ArrayBuffer);
      const tab = out.getWorksheet('Personas')!;
      expect(tab.getCell('C2').text).toBe('CRED');
      expect((tab.getCell('C2').fill as ExcelJS.FillPattern | undefined)?.fgColor?.argb).not.toBe('FF87CEEB');
      expect(tab.getCell('C3').text).toBe('CRED');
      expect((tab.getCell('B3').fill as ExcelJS.FillPattern).fgColor?.argb).toBe('FF87CEEB');
      expect(tab.getCell('A4').text).toBe('Opportunity');
      expect((tab.getCell('A4').fill as ExcelJS.FillPattern).fgColor?.argb).toBe('FF87CEEB');
      expect((tab.getCell('B4').fill as ExcelJS.FillPattern).fgColor?.argb).toBe('FF87CEEB');
      expect(tab.getCell('C4').text).toBe('');
      expect(out.worksheets.map((w) => w.name)).toEqual(['Personas']);
    } finally {
      getDb().prepare('UPDATE runs SET name = ?, config_json = ? WHERE id = ?').run(orig.name, orig.config_json, runId);
    }
  }, 60_000);

  it('does not add extra org tabs unless they are chosen, and then only those tabs', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Object Matrix');
    ws.addRow(['Object', 'Sales_Base']);
    ws.addRow(['Account', 'CRE']);
    const pre = (await uploadMatrix(Buffer.from(await wb.xlsx.writeBuffer()), 'partial-matrix.xlsx')).json();
    const created = await post('/api/matrix/links', {
      name: 'Partial matrix',
      sourceKind: pre.sourceKind,
      sourceRef: pre.sourceRef,
      environmentId: envId,
      scopeFromRunId: runId,
      addMissingRows: false,
      addMissingTabs: ['profiles'],
      sheets: [
        {
          layout: 'wide',
          sheetName: 'Object Matrix',
          include: true,
          accessType: 'object_permissions',
          subjectType: 'permission_set',
          itemColumn: 'Object',
          subjectColumns: ['Sales_Base'],
          addMissingRows: false,
        },
      ],
    });
    expect(created.statusCode).toBe(200);
    const sync = await waitForSync((await post(`/api/matrix/links/${created.json().id}/run`, { ticketKey: 'SEC-21', runId })).json().id);
    expect(sync.error ?? null).toBeNull();
    expect(sync.output.filename).toBe('partial-matrix.xlsx');
    const out = new ExcelJS.Workbook();
    await out.xlsx.load((await get(`/api/matrix/syncs/${sync.id}/download`)).rawPayload as unknown as ArrayBuffer);
    expect(out.worksheets.map((w) => w.name)).toEqual(['Object Matrix', 'Profiles']);
    expect(out.getWorksheet('Object Matrix')!.getCell('A3').text).not.toBe('Opportunity');
    expect(out.getWorksheet('Permission Sets')).toBeUndefined();
    expect(out.getWorksheet('Personas')).toBeUndefined();
    expect(out.getWorksheet('Roles')).toBeUndefined();
  }, 60_000);
});
