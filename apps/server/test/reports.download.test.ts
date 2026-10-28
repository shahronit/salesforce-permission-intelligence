import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.SPI_DATA_DIR = `${process.env.SPI_DATA_DIR ?? '.vitest-data'}/reports-download-${process.pid}`;
});

import fs from 'node:fs';
import ExcelJS from 'exceljs';
import type { FastifyInstance } from 'fastify';
import { config } from '../src/config.js';
import { getDb, closeDb, nowIso, newId } from '../src/db/client.js';
import { runExtraction } from '../src/jobs/extractionJob.js';
import { generateReports } from '../src/reports/generate.js';
import { createApp } from '../src/app.js';

type FileRow = { id: string; kind: string; filename: string; byte_size: number; category: string | null };

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const OBJECT_HEADERS = [
  'Permission Set ID',
  'Permission Set Name',
  'Object',
  'Create',
  'Read',
  'Edit',
  'Delete',
  'View All Records',
  'Modify All Records',
  'Source Channel',
  'Extraction Status',
];

describe('report formatting and downloads', () => {
  let app: FastifyInstance;
  let cookie: string;
  let csrf: string;
  let runId: string;

  beforeAll(async () => {
    fs.rmSync(config.dataDir, { recursive: true, force: true });
    fs.mkdirSync(config.dataDir, { recursive: true });
    const envId = newId('env_');
    getDb()
      .prepare('INSERT INTO environments(id,alias,label,status,created_at) VALUES(?,?,?,?,?)')
      .run(envId, 'fixtureSandbox', 'Sandbox', 'Unknown', nowIso());
    runId = newId('run_');
    const configJson = JSON.stringify({
      environmentIds: [envId],
      personaMode: 'both',
      categories: ['permission_sets', 'profiles', 'permission_set_groups', 'user_assignments', 'object_permissions', 'field_level_security', 'system_permissions'],
      includeUnassignedPermissionSets: true,
      includeInactiveUsers: true,
      includeDataDictionary: true,
      runValidation: true,
      compareEnvironments: false,
      generateEffectiveAccess: true,
      outputFormat: 'both',
      zipCsv: true,
      sampleRecordAccessChecks: true,
    });
    getDb()
      .prepare('INSERT INTO runs(id,environment_id,status,config_json,initiator,created_at) VALUES(?,?,?,?,?,?)')
      .run(runId, envId, 'Queued', configJson, 'test', nowIso());
    await runExtraction(runId);

    app = await createApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { password: 'test-password-1', confirmPassword: 'test-password-1' },
    });
    expect(res.statusCode).toBe(200);
    csrf = res.json().csrfToken;
    const setCookie = res.headers['set-cookie'];
    cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0];
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    closeDb();
    fs.rmSync(config.dataDir, { recursive: true, force: true });
  });

  const files = () => getDb().prepare('SELECT * FROM generated_files WHERE run_id = ?').all(runId) as FileRow[];
  const download = (id: string, withCookie = true) =>
    app.inject({ method: 'GET', url: `/api/files/${id}`, headers: withCookie ? { cookie } : {} });

  it('serves the workbook as an xlsx attachment with readable, styled tables', async () => {
    const xlsx = files().find((f) => f.kind === 'xlsx')!;
    expect(xlsx.filename).toMatch(/_permission_inventory_\d{8}_\d{6}\.xlsx$/);
    const res = await download(xlsx.id);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe(XLSX_TYPE);
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="${xlsx.filename}"; filename*=UTF-8''${encodeURIComponent(xlsx.filename)}`,
    );
    expect(Number(res.headers['content-length'])).toBe(xlsx.byte_size);
    expect(res.headers['cache-control']).toBe('no-store');

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.rawPayload as unknown as ArrayBuffer);
    const names = wb.worksheets.map((w) => w.name);
    expect(names[0]).toBe('Read Me and Extraction Summary');
    expect(names).toEqual(expect.arrayContaining(['Scope', 'Object Permissions', 'Field-Level Security', 'Data Dictionary']));

    const ws = wb.getWorksheet('Object Permissions')!;
    const header = (ws.getRow(1).values as unknown[]).slice(1);
    expect(header).toEqual(OBJECT_HEADERS);
    expect(ws.getRow(1).getCell(1).font?.bold).toBe(true);
    expect((ws.getRow(1).getCell(1).fill as ExcelJS.FillPattern).fgColor?.argb).toBe('FF1F4E78');
    expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
    expect(ws.rowCount).toBeGreaterThan(1);
    expect(['TRUE', 'FALSE', 'NOT_RETRIEVED', 'INACCESSIBLE', 'NOT_APPLICABLE', 'UNKNOWN']).toContain(ws.getRow(2).getCell(4).value);
    expect(ws.getColumn(2).width).toBeGreaterThanOrEqual(10);
    expect(ws.getColumn(2).width).toBeLessThanOrEqual(60);

    const inv = wb.getWorksheet('Permission Set Inventory')!;
    const invHeader = (inv.getRow(1).values as unknown[]).slice(1);
    const ownedCol = invHeader.indexOf('Owned By Profile') + 1;
    expect(ownedCol).toBeGreaterThan(0);
    expect(['TRUE', 'FALSE']).toContain(inv.getRow(2).getCell(ownedCol).value);

    const readme = wb.getWorksheet('Read Me and Extraction Summary')!;
    const readmeText = readme.getSheetValues().flat().map((v) => (typeof v === 'object' && v && 'result' in v ? v.result : v));
    expect(readmeText).toEqual(expect.arrayContaining(['Organization ID', '00D000000000001AAA', 'Object Permissions']));
  });

  it('serves CSV files with BOM, readable headers, CRLF and a text/csv content type', async () => {
    const csv = files().find((f) => f.kind === 'csv' && f.filename === 'object_permissions.csv')!;
    const res = await download(csv.id);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toContain('attachment; filename="object_permissions.csv"');
    const body = res.rawPayload.toString('utf8');
    expect(body.charCodeAt(0)).toBe(0xfeff);
    const lines = body.slice(1).split('\r\n');
    expect(lines[0]).toBe(OBJECT_HEADERS.join(','));
    expect(lines.at(-1)).toBe('');
    expect(body.slice(1)).not.toMatch(/[^\r]\n/);
  });

  it('serves the CSV bundle as a zip attachment', async () => {
    const zip = files().find((f) => f.kind === 'zip')!;
    expect(zip.filename).toMatch(/_permission_inventory_\d{8}_\d{6}_csv\.zip$/);
    const res = await download(zip.id);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toContain(`filename="${zip.filename}"`);
    expect(res.rawPayload.subarray(0, 2).toString('latin1')).toBe('PK');
  });

  it('requires a session and rejects unknown files', async () => {
    const xlsx = files().find((f) => f.kind === 'xlsx')!;
    expect((await download(xlsx.id, false)).statusCode).toBe(401);
    expect((await download('fil_does_not_exist')).statusCode).toBe(404);
  });

  it('exports a full results tab as CSV', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/runs/${runId}/data/object/csv`, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toMatch(/filename="run_object_\d{8}_\d{6}\.csv"/);
    const lines = res.rawPayload.toString('utf8').slice(1).split('\r\n').filter(Boolean);
    const total = (getDb().prepare('SELECT COUNT(*) AS c FROM perm_object WHERE run_id = ?').get(runId) as { c: number }).c;
    expect(lines[0].startsWith('Permission Set ID,Permission Set Name,Object,Create')).toBe(true);
    expect(lines.length).toBe(total + 1);

    const picked = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/data/object/csv?columns=sobject_type,permissions_read,run_id`,
      headers: { cookie },
    });
    expect(picked.rawPayload.toString('utf8').slice(1).split('\r\n')[0]).toBe('Object,Read');
  });

  it('leaves empty sheets out of the workbook and CSV bundle and lists them in the Read Me', async () => {
    const xlsx = files().find((f) => f.kind === 'xlsx')!;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await download(xlsx.id)).rawPayload as unknown as ArrayBuffer);
    const names = wb.worksheets.map((w) => w.name);
    expect(names).not.toContain('Sharing Rules and Configuration');
    for (const ws of wb.worksheets) {
      if (ws.name !== 'Read Me and Extraction Summary') expect(ws.rowCount, ws.name).toBeGreaterThan(1);
    }
    const readme = wb.getWorksheet('Read Me and Extraction Summary')!.getSheetValues().flat();
    expect(readme).toEqual(expect.arrayContaining(['Not Included (no rows in this run)', 'Sharing Rules and Configuration']));
    expect(files().some((f) => f.filename === 'sharing_rules_and_configuration.csv')).toBe(false);
    expect(files().filter((f) => f.kind === 'csv').every((f) => (f as FileRow & { row_count: number }).row_count > 0)).toBe(true);
  });

  it('reports profile-level permissions by profile name', async () => {
    const xlsx = files().find((f) => f.kind === 'xlsx')!;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await download(xlsx.id)).rawPayload as unknown as ArrayBuffer);
    const ws = wb.getWorksheet('Profile Object Permissions')!;
    expect((ws.getRow(1).values as unknown[]).slice(1, 4)).toEqual(['Profile Name', 'User License', 'Object']);
    expect(ws.getRow(2).getCell(1).value).toBe('System Administrator');
    expect(ws.getRow(2).getCell(9).value).toBe('TRUE');
    expect(wb.getWorksheet('Profile Field-Level Security')!.getRow(2).getCell(1).value).toBe('System Administrator');
    expect(wb.getWorksheet('Profile System Permissions')!.rowCount).toBeGreaterThan(1);

    const tab = await app.inject({ method: 'GET', url: `/api/runs/${runId}/data/profileObject`, headers: { cookie } });
    expect(tab.json().rows[0]).toMatchObject({ profile_name: 'System Administrator', sobject_type: 'Account' });
    expect(tab.json().rows[0]).not.toHaveProperty('row_key');
  });

  it('lists exportable sheets with row counts and readable column labels', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/runs/${runId}/export-sheets`, headers: { cookie } });
    const sheets = res.json().sheets as Array<{ key: string; rowCount: number; columns: Array<{ name: string; label: string }> }>;
    const obj = sheets.find((s) => s.key === 'object_permissions')!;
    expect(obj.rowCount).toBeGreaterThan(0);
    expect(obj.columns[2]).toEqual({ name: 'sobject_type', label: 'Object' });
    expect(sheets.find((s) => s.key === 'sharing_rules_and_configuration')!.rowCount).toBe(0);
  });

  it('builds a custom export with only the selected sheets and columns', async () => {
    const post = (body: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: `/api/runs/${runId}/exports`, headers: { cookie, 'x-spi-csrf': csrf }, payload: body });
    const selection = {
      format: 'xlsx',
      sheets: [
        { key: 'object_permissions', columns: ['permission_set_name', 'sobject_type', 'permissions_read'] },
        { key: 'sharing_rules_and_configuration', columns: ['label'] },
      ],
    };
    const res = await post(selection);
    expect(res.statusCode).toBe(200);
    expect(res.json().omitted).toEqual(['Sharing Rules and Configuration']);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await download(res.json().fileId)).rawPayload as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Read Me and Extraction Summary', 'Object Permissions']);
    expect((wb.getWorksheet('Object Permissions')!.getRow(1).values as unknown[]).slice(1)).toEqual(['Permission Set Name', 'Object', 'Read']);

    const again = await post(selection);
    expect(again.json().filename).not.toBe(res.json().filename);

    const csv = await post({ format: 'csv', sheets: [{ key: 'object_permissions', columns: ['sobject_type'] }] });
    expect(csv.json().filename).toMatch(/_selected_object_permissions\.csv$/);
    expect((await download(csv.json().fileId)).rawPayload.toString('utf8').slice(1).split('\r\n')[0]).toBe('Object');

    const zip = await post({ format: 'zip', sheets: [{ key: 'object_permissions', columns: ['sobject_type'] }], includeScope: true });
    expect(zip.json().filename).toMatch(/_selected_csv\.zip$/);
    expect((await download(zip.json().fileId)).rawPayload.subarray(0, 2).toString('latin1')).toBe('PK');

    expect((await post({ format: 'xlsx', sheets: [{ key: 'object_permissions', columns: ['nope'] }] })).statusCode).toBe(400);
    expect((await post({ format: 'xlsx', sheets: [{ key: 'sharing_rules_and_configuration', columns: ['label'] }] })).statusCode).toBe(400);
    const registered = files().map((f) => f.filename.toLowerCase());
    expect(new Set(registered).size).toBe(registered.length);
  });

  it('writes a valid styled workbook in streaming mode for large datasets', async () => {
    const before = new Set(files().map((f) => f.id));
    await generateReports(runId, 'xlsx', { tableModeMaxRows: 0 });
    const xlsx = files().find((f) => f.kind === 'xlsx' && !before.has(f.id))!;
    expect(files().filter((f) => f.kind === 'xlsx' && f.filename === xlsx.filename)).toHaveLength(1);
    const res = await download(xlsx.id);
    expect(res.statusCode).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.rawPayload as unknown as ArrayBuffer);
    const ws = wb.getWorksheet('Object Permissions')!;
    expect((ws.getRow(1).values as unknown[]).slice(1)).toEqual(OBJECT_HEADERS);
    expect(ws.getRow(1).getCell(1).font?.bold).toBe(true);
    expect(ws.autoFilter).toBeTruthy();
    expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
  });
});
