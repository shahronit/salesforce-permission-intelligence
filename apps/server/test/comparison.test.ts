import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.SPI_DATA_DIR = `${process.env.SPI_DATA_DIR ?? '.vitest-data'}/comparison-${process.pid}`;
});

import fs from 'node:fs';
import ExcelJS from 'exceljs';
import { filterSubjectsToPersona, personaNameFromRun, suggestRunName } from '@spi/shared';
import { config } from '../src/config.js';
import { closeDb, getDb, newId, nowIso } from '../src/db/client.js';
import { compareRuns } from '../src/analysis/comparison.js';
import { runExtraction } from '../src/jobs/extractionJob.js';
import { maybeAutoCompare, runName } from '../src/jobs/runner.js';
import { exportComparison } from '../src/reports/comparisonExport.js';

const BASE_CATEGORIES = ['permission_sets', 'profiles', 'object_permissions', 'field_level_security', 'system_permissions', 'roles_public_groups'];

function insertEnv(alias: string) {
  const id = newId('env_');
  getDb().prepare('INSERT INTO environments(id,alias,label,status,created_at) VALUES(?,?,?,?,?)').run(id, alias, 'Sandbox', 'Unknown', nowIso());
  return id;
}

async function extract(envId: string, categories: string[], batchId: string | null = null) {
  const runId = newId('run_');
  const cfg = {
    environmentIds: [envId],
    personaMode: 'both',
    categories,
    includeUnassignedPermissionSets: true,
    includeInactiveUsers: true,
    includeDataDictionary: false,
    runValidation: false,
    compareEnvironments: true,
    generateEffectiveAccess: false,
    outputFormat: 'xlsx',
    zipCsv: false,
    sampleRecordAccessChecks: false,
  };
  getDb()
    .prepare('INSERT INTO runs(id,environment_id,status,config_json,initiator,created_at,name,batch_id) VALUES(?,?,?,?,?,?,?,?)')
    .run(runId, envId, 'Queued', JSON.stringify(cfg), 'test', nowIso(), 'User persona - Field Technician', batchId);
  await runExtraction(runId);
  return runId;
}

describe('run names', () => {
  it('suggests a persona name from the selected users’ common title', () => {
    expect(suggestRunName([{ name: 'A', title: 'Field Technician' }, { name: 'B', title: 'Field Technician' }])).toBe(
      'User persona - Field Technician',
    );
    expect(suggestRunName([{ name: 'Alex', title: null }])).toBe('User persona - Alex');
    expect(suggestRunName([{ name: 'A', title: 'Rep' }, { name: 'B', title: 'Manager' }])).toBe('User persona - Rep +1 more');
    expect(suggestRunName([], 'Sales Console')).toBe('App - Sales Console');
    expect(runName({ name: '  My audit  ' })).toBe('My audit');
    expect(runName({})).toBe('Full org inventory');
  });

  it('reads a single persona from a persona run name and filters workbook subjects to it', () => {
    expect(personaNameFromRun('User persona - Field Technician')).toBe('Field Technician');
    expect(personaNameFromRun('user persona - Sales Rep')).toBe('Sales Rep');
    expect(personaNameFromRun('User persona - Rep +1 more')).toBeNull();
    expect(personaNameFromRun('Full org inventory')).toBeNull();
    expect(filterSubjectsToPersona(['Sales Rep', 'Sales Manager'], 'Sales Rep', 'persona')).toEqual({
      keep: ['Sales Rep'],
      skipped: ['Sales Manager'],
      personaMissing: false,
    });
    expect(filterSubjectsToPersona(['User persona - Sales Rep', 'Manager'], 'Sales Rep', 'persona')).toEqual({
      keep: ['User persona - Sales Rep'],
      skipped: ['Manager'],
      personaMissing: false,
    });
    expect(filterSubjectsToPersona(['Sales_Base', 'Sales_Manager_Plus'], 'Sales Rep', 'permission_set')).toEqual({
      keep: ['Sales_Base', 'Sales_Manager_Plus'],
      skipped: [],
      personaMissing: false,
    });
    expect(filterSubjectsToPersona(['Sales Manager'], 'Sales Rep', 'persona')).toEqual({
      keep: [],
      skipped: ['Sales Manager'],
      personaMissing: true,
    });
  });
});

describe('org comparison', () => {
  let prodRun: string;
  let uatRun: string;
  let batchId: string;

  beforeAll(async () => {
    fs.rmSync(config.dataDir, { recursive: true, force: true });
    fs.mkdirSync(config.dataDir, { recursive: true });
    batchId = newId('bat_');
    prodRun = await extract(insertEnv('Prod'), BASE_CATEGORIES, batchId);
    uatRun = await extract(insertEnv('UAT'), BASE_CATEGORIES.filter((c) => c !== 'field_level_security'), batchId);
    const db = getDb();
    db.prepare(`DELETE FROM perm_object WHERE run_id = ? AND permission_set_name = 'Sales_Base' AND sobject_type = 'Opportunity'`).run(uatRun);
    db.prepare(`UPDATE perm_object SET permissions_delete = 'TRUE' WHERE run_id = ? AND permission_set_name = 'Sales_Base' AND sobject_type = 'Account'`).run(uatRun);
    db.prepare(`UPDATE perm_object SET permissions_modify_all = 'FALSE' WHERE run_id = ? AND permission_set_id = '0PS000000000003AAA'`).run(uatRun);
    db.prepare(
      `INSERT INTO sf_groups(run_id,id,name,developer_name,type,related_id,source_channel,extraction_status) VALUES(?,?,?,?,?,?,?,?)`,
    ).run(uatRun, '00G0000000000UATAA', 'UAT Testers', 'UAT_Testers', 'Regular', null, 'FIXTURE', 'Verified');
  }, 60_000);

  afterAll(() => {
    closeDb();
    fs.rmSync(config.dataDir, { recursive: true, force: true });
  });

  const rows = (cmp: string) =>
    getDb().prepare('SELECT * FROM comparison_rows WHERE comparison_id = ?').all(cmp) as Array<{
      category: string;
      resource_key: string;
      production_value: string | null;
      sandbox_value: string | null;
      difference_status: string;
    }>;

  it('reports what is missing on each side and what differs, using the org labels', () => {
    const cmp = compareRuns(prodRun, uatRun);
    const c = getDb().prepare('SELECT * FROM comparisons WHERE id = ?').get(cmp) as { name: string; left_label: string; right_label: string };
    expect(c).toMatchObject({ name: 'Prod vs UAT', left_label: 'Prod', right_label: 'UAT' });
    const all = rows(cmp);
    const find = (key: string) => all.find((r) => r.resource_key === key);

    expect(find('Permission set: Sales_Base | Opportunity')).toMatchObject({ difference_status: 'Missing in UAT', sandbox_value: null });
    expect(find('Permission set: Sales_Base | Account')).toMatchObject({
      difference_status: 'Different',
      production_value: 'Read, Create, Edit',
      sandbox_value: 'Read, Create, Edit, Delete',
    });
    expect(find('Profile: System Administrator | Account')?.difference_status).toBe('Different');
    expect(find('UAT_Testers')).toMatchObject({ category: 'public_groups', difference_status: 'Missing in Prod' });
    expect(all.find((r) => r.category === 'field_level_security')).toMatchObject({
      resource_key: 'not_compared',
      difference_status: 'Not compared',
    });
    expect(all.some((r) => r.category === 'field_level_security' && r.difference_status.startsWith('Missing'))).toBe(false);
    expect(all.find((r) => r.resource_key === 'same_org')?.difference_status).toBe('Same organization');
    expect(all.some((r) => r.resource_key.includes('X00e'))).toBe(false);
  });

  it('accepts custom labels such as UAT and Dev', () => {
    const cmp = compareRuns(uatRun, prodRun, { leftLabel: 'UAT', rightLabel: 'Dev' });
    expect(rows(cmp).find((r) => r.resource_key === 'Permission set: Sales_Base | Opportunity')?.difference_status).toBe('Missing in UAT');
  });

  it('rejects comparing a run with itself', () => {
    expect(() => compareRuns(prodRun, prodRun)).toThrow(/two different runs/);
  });

  it('compares automatically once every run started together has finished', () => {
    const ids = maybeAutoCompare(uatRun);
    expect(ids).toHaveLength(1);
    const c = getDb().prepare('SELECT * FROM comparisons WHERE id = ?').get(ids[0]) as { name: string; production_run_id: string };
    expect(c.production_run_id).toBe(prodRun);
    expect(c.name).toBe('User persona - Field Technician: Prod vs UAT');
    expect(maybeAutoCompare(prodRun)).toEqual([]);
  });

  it('exports a summary and one sheet per category', async () => {
    const cmp = compareRuns(prodRun, uatRun);
    const { file, filename } = await exportComparison(cmp, 'xlsx');
    expect(filename).toMatch(/^Prod_vs_UAT_comparison_\d{8}_\d{6}\.xlsx$/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    expect(wb.worksheets[0].name).toBe('Summary');
    expect(wb.worksheets.map((w) => w.name)).toEqual(expect.arrayContaining(['Object permissions', 'Public groups']));
    const header = (wb.getWorksheet('Object permissions')!.getRow(1).values as unknown[]).slice(1);
    expect(header).toEqual(['Item', 'Prod value', 'UAT value', 'Result', 'Explanation']);

    const csv = await exportComparison(cmp, 'csv');
    expect(fs.readFileSync(csv.file, 'utf8').slice(1).split('\r\n')[0]).toBe('Category,Item,Prod value,UAT value,Result,Explanation');
  });
});
