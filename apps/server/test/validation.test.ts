import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.SPI_DATA_DIR = `${process.env.SPI_DATA_DIR ?? '.vitest-data'}/validation-${process.pid}`;
});

import fs from 'node:fs';
import ExcelJS from 'exceljs';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { closeDb, getDb, newId, nowIso } from '../src/db/client.js';
import { runExtraction } from '../src/jobs/extractionJob.js';
import { detectLayout } from '../src/validation/layouts.js';

type ResultRow = { subject: string; item: string; result: string; explanation: string; expected: string; actual: string; access_type: string };

const PROFILE_OBJECT_HEADERS = ['Profile Name', 'User License', 'Object', 'Create', 'Read', 'Edit', 'Delete', 'View All Records', 'Modify All Records'];
const PS_OBJECT_HEADERS = ['Permission Set Name', 'Object', 'Create', 'Read', 'Edit', 'Delete', 'View All Records', 'Modify All Records'];

const csv = (rows: string[][]) => Buffer.from(rows.map((r) => r.map((c) => (/[",]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',')).join('\r\n'));

describe('validate access against an uploaded sheet', () => {
  let app: FastifyInstance;
  let cookie: string;
  let csrf: string;
  let runId: string;

  beforeAll(async () => {
    fs.rmSync(config.dataDir, { recursive: true, force: true });
    fs.mkdirSync(config.dataDir, { recursive: true });
    const envId = newId('env_');
    getDb().prepare('INSERT INTO environments(id,alias,label,status,created_at) VALUES(?,?,?,?,?)').run(envId, 'fixtureSandbox', 'Sandbox', 'Unknown', nowIso());
    runId = newId('run_');
    const cfg = {
      environmentIds: [envId],
      personaMode: 'both',
      categories: ['permission_sets', 'profiles', 'permission_set_groups', 'user_assignments', 'object_permissions', 'system_permissions', 'roles_public_groups'],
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
      .run(runId, envId, 'Queued', JSON.stringify(cfg), 'test', nowIso(), 'User persona - Account Executive');
    await runExtraction(runId);
    // The fixture has no profile-owned permission set for Custom Sales User; give it an empty one so the user's
    // combined access is fully linked.
    getDb().prepare(`UPDATE sf_profiles SET permission_set_id = '0PS0000000000X1AAA' WHERE run_id = ? AND name = 'Custom Sales User'`).run(runId);

    app = await createApp();
    const res = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: 'test-password-1', confirmPassword: 'test-password-1' } });
    csrf = res.json().csrfToken;
    const setCookie = res.headers['set-cookie'];
    cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0];
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    closeDb();
    fs.rmSync(config.dataDir, { recursive: true, force: true });
  });

  const upload = (body: Buffer, filename: string, run = runId) =>
    app.inject({
      method: 'POST',
      url: `/api/validations/upload?runId=${run}`,
      headers: { cookie, 'x-spi-csrf': csrf, 'content-type': 'application/octet-stream', 'x-spi-filename': encodeURIComponent(filename) },
      payload: body,
    });
  const check = (id: string, sheets: unknown[]) =>
    app.inject({ method: 'POST', url: `/api/validations/${id}/check`, headers: { cookie, 'x-spi-csrf': csrf }, payload: { sheets } });
  const rows = (id: string) =>
    getDb().prepare('SELECT * FROM validation_rows WHERE validation_id = ? ORDER BY seq').all(id) as ResultRow[];
  const autoSheets = (sheets: Array<{ name: string; detected: { accessType: string; subjectType: string; mapping: Record<string, string> } | null }>) =>
    sheets.map((s) => ({
      sheetName: s.name,
      include: Boolean(s.detected),
      accessType: s.detected?.accessType ?? 'object_permissions',
      subjectType: s.detected?.subjectType ?? 'profile',
      mapping: s.detected?.mapping ?? {},
    }));

  it('recognizes this app’s export layouts', () => {
    expect(detectLayout(PROFILE_OBJECT_HEADERS, 'Profile Object Permissions')).toMatchObject({
      accessType: 'object_permissions',
      subjectType: 'profile',
      mapping: { subject: 'Profile Name', object: 'Object', read: 'Read', modify_all: 'Modify All Records' },
    });
    expect(detectLayout(['Permission Set Name', 'Object', 'Field API Name', 'Read', 'Edit'])).toMatchObject({ accessType: 'field_permissions', subjectType: 'permission_set' });
    expect(detectLayout(['Assignee Username', 'Permission Set Name', 'Is Profile'])).toMatchObject({
      accessType: 'assignments',
      subjectType: 'user',
      mapping: { subject: 'Assignee Username', permission_set: 'Permission Set Name' },
    });
    expect(detectLayout(['User', 'Username', 'Public Group', 'Group API Name'])).toMatchObject({ accessType: 'public_groups', mapping: { subject: 'Username' } });
    expect(detectLayout(['Random', 'Columns'])).toBeNull();
  });

  it('reports match, mismatch, missing, extra, and unknown subjects for an edited CSV export', async () => {
    const res = await upload(
      csv([
        PS_OBJECT_HEADERS,
        ['Sales_Base', 'Account', 'TRUE', 'TRUE', 'TRUE', 'FALSE', 'FALSE', 'FALSE'],
        ['Sales_Base', 'Contact', 'FALSE', 'TRUE', 'FALSE', 'FALSE', 'FALSE', 'FALSE'],
        ['Sales Manager Plus', 'Account', 'yes', 'y', '1', 'x', '', 'no'],
        ['Sales_Manager_Plus', 'Opportunity', 'FALSE', 'FALSE', 'FALSE', 'FALSE', 'FALSE', 'FALSE'],
        ['Not_A_Real_Set', 'Account', 'TRUE', 'TRUE', 'TRUE', 'TRUE', 'TRUE', 'TRUE'],
      ]),
      'expected.csv',
    );
    expect(res.statusCode).toBe(200);
    const up = res.json();
    expect(up.sheets[0].detected).toMatchObject({ accessType: 'object_permissions', subjectType: 'permission_set' });
    const done = await check(up.id, autoSheets(up.sheets));
    expect(done.statusCode).toBe(200);
    const all = rows(up.id);
    const find = (subject: string, item: string) => all.find((r) => r.subject === subject && r.item === item);
    expect(find('Sales_Base', 'Account')?.result).toBe('Match');
    expect(find('Sales_Base', 'Contact')).toMatchObject({ result: 'Missing in org', actual: 'No access' });
    expect(find('Sales Manager Plus', 'Account')).toMatchObject({ result: 'Mismatch' });
    expect(find('Sales Manager Plus', 'Account')!.explanation).toContain('View All: expected No, org Yes');
    expect(find('Sales_Manager_Plus', 'Opportunity')?.result).toBe('Match');
    expect(find('Sales_Base', 'Opportunity')).toMatchObject({ result: 'Extra in org', expected: 'Not listed' });
    expect(find('Not_A_Real_Set', 'Account')?.result).toBe('Subject not found');
    expect(done.json().summary.byResult).toMatchObject({ Match: 2, 'Missing in org': 1, Mismatch: 1, 'Extra in org': 1, 'Subject not found': 1 });
  });

  it('reads every worksheet of an .xlsx and checks profile-level access', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Read Me').addRow(['Notes only']);
    const ws = wb.addWorksheet('Profile Object Permissions');
    ws.addRow(PROFILE_OBJECT_HEADERS);
    ws.addRow(['System Administrator', 'Salesforce', 'Account', true, true, true, true, true, false]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const res = await upload(buf, 'profiles.xlsx');
    expect(res.statusCode).toBe(200);
    const up = res.json();
    expect(up.sheets.map((s: { name: string }) => s.name)).toEqual(['Read Me', 'Profile Object Permissions']);
    expect(up.sheets[0].detected).toBeNull();
    expect((await check(up.id, autoSheets(up.sheets))).statusCode).toBe(200);
    const r = rows(up.id).find((x) => x.item === 'Account')!;
    expect(r).toMatchObject({ subject: 'System Administrator', result: 'Mismatch' });
    expect(r.explanation).toContain('Modify All: expected No, org Yes');
  });

  it('accepts a custom layout with manual mapping and reports uncovered categories as not in this run', async () => {
    const res = await upload(
      csv([
        ['Who', 'Obj', 'Fld', 'Can read', 'Can edit'],
        ['Sales_Base', 'Account', 'AnnualRevenue', 'Yes', 'No'],
      ]),
      'business.csv',
    );
    const up = res.json();
    expect(up.sheets[0].detected).toBeNull();
    const sheet = {
      sheetName: up.sheets[0].name,
      include: true,
      accessType: 'field_permissions',
      subjectType: 'permission_set',
      mapping: { subject: 'Who', object: 'Obj', field: 'Fld', read: 'Can read', edit: 'Can edit' },
    };
    expect((await check(up.id, [sheet])).statusCode).toBe(200);
    expect(rows(up.id)).toEqual([
      expect.objectContaining({ item: 'Account.AnnualRevenue', result: 'Not in this run', explanation: expect.stringContaining('not extracted in this run') }),
    ]);

    const bad = await check(up.id, [{ ...sheet, mapping: { ...sheet.mapping, nonsense: 'Who' } }]);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('Unknown field');
    const missing = await check(up.id, [{ ...sheet, mapping: { subject: 'Who' } }]);
    expect(missing.statusCode).toBe(400);
  });

  it('combines a user’s profile and permission sets, and resolves personas by job title', async () => {
    const res = await upload(
      csv([
        ['Subject Type', 'Subject', 'Object', 'Read', 'Edit', 'Modify All Records'],
        ['User', 'sales.rep@example.test', 'Opportunity', 'TRUE', 'TRUE', 'FALSE'],
        ['User', 'Alex Rivera', 'Opportunity', 'TRUE', 'TRUE', 'TRUE'],
        ['Persona', 'User persona - System Administrator', 'Account', 'TRUE', 'TRUE', 'TRUE'],
        ['Persona', 'Field Technician', 'Account', 'TRUE', 'FALSE', 'FALSE'],
        ['Team', 'Someone', 'Account', 'TRUE', 'FALSE', 'FALSE'],
      ]),
      'mixed.csv',
    );
    const up = res.json();
    expect(up.sheets[0].detected).toMatchObject({ accessType: 'object_permissions', subjectType: 'column' });
    expect((await check(up.id, autoSheets(up.sheets))).statusCode).toBe(200);
    const all = rows(up.id);
    expect(all.find((r) => r.subject === 'sales.rep@example.test' && r.item === 'Opportunity')?.result).toBe('Match');
    expect(all.find((r) => r.subject === 'Alex Rivera' && r.item === 'Opportunity')).toMatchObject({ result: 'Mismatch', explanation: expect.stringContaining('Modify All') });
    const persona = all.find((r) => r.subject === 'User persona - System Administrator')!;
    expect(persona.result).toBe('Match');
    expect(persona.explanation).toContain('job title');
    expect(all.find((r) => r.subject === 'Field Technician')?.result).toBe('Subject not found');
    expect(all.find((r) => r.subject === 'Someone')).toMatchObject({ result: 'Needs review', explanation: expect.stringContaining('Unknown subject type') });
  });

  it('checks only the same persona as a persona-scoped extraction run', async () => {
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
      const res = await upload(
        csv([
          ['Subject Type', 'Subject', 'Object', 'Read', 'Edit'],
          ['Persona', 'Account Executive', 'Account', 'TRUE', 'TRUE'],
          ['Persona', 'Sales Manager', 'Account', 'TRUE', 'TRUE'],
          ['User', 'sales.rep@example.test', 'Opportunity', 'TRUE', 'TRUE'],
        ]),
        'persona-scope.csv',
      );
      expect(res.statusCode).toBe(200);
      const up = res.json();
      expect((await check(up.id, autoSheets(up.sheets))).statusCode).toBe(200);
      const all = rows(up.id);
      expect(all.filter((r) => r.subject === 'Sales Manager')).toEqual([]);
      expect(all.some((r) => r.subject === 'Account Executive')).toBe(true);
      expect(all.find((r) => r.subject === 'sales.rep@example.test' && r.item === 'Opportunity')?.result).toBe('Match');
    } finally {
      getDb().prepare('UPDATE runs SET name = ?, config_json = ? WHERE id = ?').run(orig.name, orig.config_json, runId);
    }
  });

  it('checks permission set and group assignments per user', async () => {
    const res = await upload(
      csv([
        ['Username', 'Permission Set', 'Assigned'],
        ['sales.mgr@example.test', 'Sales_Managers', 'TRUE'],
        ['sales.mgr@example.test', 'Sales Base', 'TRUE'],
        ['sales.rep@example.test', 'Sales_Manager_Plus', 'FALSE'],
        ['sales.rep@example.test', 'Admin_Tools', 'TRUE'],
      ]),
      'assignments.csv',
    );
    const up = res.json();
    expect(up.sheets[0].detected).toMatchObject({ accessType: 'assignments', subjectType: 'user' });
    expect((await check(up.id, autoSheets(up.sheets))).statusCode).toBe(200);
    const all = rows(up.id);
    const r = (s: string, i: string) => all.find((x) => x.subject === s && x.item === i)?.result;
    expect(r('sales.mgr@example.test', 'Sales_Managers')).toBe('Match');
    expect(r('sales.mgr@example.test', 'Sales Base')).toBe('Match');
    expect(r('sales.rep@example.test', 'Sales_Manager_Plus')).toBe('Match');
    expect(r('sales.rep@example.test', 'Admin_Tools')).toBe('Missing in org');
    expect(all.some((x) => x.result === 'Extra in org' && x.subject === 'sales.rep@example.test' && x.item === 'Sales_Base')).toBe(true);
  });

  it('rejects unsupported and oversized files, and unknown runs', async () => {
    const xls = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    const old = await upload(xls, 'legacy.xls');
    expect(old.statusCode).toBe(400);
    expect(old.json().error).toContain('.xls');
    expect((await upload(Buffer.from('a,b'), 'notes.pdf')).statusCode).toBe(400);
    expect((await upload(Buffer.alloc(20 * 1024 * 1024 + 10, 0x41), 'huge.csv')).statusCode).toBe(413);
    expect((await upload(csv([['a']]), 'x.csv', 'run_missing')).statusCode).toBe(404);
    const noCsrf = await app.inject({
      method: 'POST',
      url: `/api/validations/upload?runId=${runId}`,
      headers: { cookie, 'content-type': 'application/octet-stream' },
      payload: csv([PS_OBJECT_HEADERS]),
    });
    expect(noCsrf.statusCode).toBe(403);
  });

  it('exports results with formula-like cells neutralized, and serves templates that map automatically', async () => {
    const res = await upload(csv([PS_OBJECT_HEADERS, ['=HYPERLINK("http://x")', 'Account', 'TRUE', 'TRUE', 'TRUE', 'FALSE', 'FALSE', 'FALSE']]), 'inject.csv');
    const up = res.json();
    await check(up.id, autoSheets(up.sheets));
    const out = await app.inject({ method: 'GET', url: `/api/validations/${up.id}/export?format=csv`, headers: { cookie } });
    expect(out.statusCode).toBe(200);
    expect(out.headers['content-disposition']).toMatch(/sheet_validation_\d{8}_\d{6}\.csv/);
    expect(out.body).toContain(`"'=HYPERLINK(""http://x"")"`);
    const xlsx = await app.inject({ method: 'GET', url: `/api/validations/${up.id}/export?format=xlsx`, headers: { cookie } });
    expect(xlsx.statusCode).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.rawPayload as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Summary', 'Object permissions']);

    const tpl = await app.inject({ method: 'GET', url: '/api/validations/template?accessType=field_permissions&subjectType=persona', headers: { cookie } });
    expect(tpl.statusCode).toBe(200);
    const headers = tpl.body.replace(/^\uFEFF/, '').split('\r\n')[0].split(',');
    expect(detectLayout(headers)).toMatchObject({ accessType: 'field_permissions', subjectType: 'persona' });
    expect((await app.inject({ method: 'GET', url: '/api/validations/template?accessType=assignments&subjectType=profile', headers: { cookie } })).statusCode).toBe(400);

    const del = await app.inject({ method: 'DELETE', url: `/api/validations/${up.id}`, headers: { cookie, 'x-spi-csrf': csrf } });
    expect(del.statusCode).toBe(200);
    expect(rows(up.id)).toHaveLength(0);
  });
});
