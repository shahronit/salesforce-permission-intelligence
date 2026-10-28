import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { runConfigSchema } from '@spi/shared';
import { config } from '../src/config.js';
import { getDb, closeDb, nowIso, newId } from '../src/db/client.js';
import { runExtraction } from '../src/jobs/extractionJob.js';
import { compareRuns } from '../src/analysis/comparison.js';
import { runOutputDir } from '../src/reports/csvSafe.js';

describe('fixture extraction', () => {
  beforeAll(() => {
    fs.mkdirSync(config.dataDir, { recursive: true });
    getDb();
  });
  afterAll(() => closeDb());

  it('extracts permission sets and writes verified files', async () => {
    const existing = getDb().prepare('SELECT id FROM environments WHERE alias = ?').get('fixtureSandbox') as
      | { id: string }
      | undefined;
    const envId = existing?.id ?? newId('env_');
    if (!existing) {
      getDb()
        .prepare('INSERT INTO environments(id,alias,label,status,created_at) VALUES(?,?,?,?,?)')
        .run(envId, 'fixtureSandbox', 'Sandbox', 'Unknown', nowIso());
    }
    const runId = newId('run_');
    const configJson = JSON.stringify({
      environmentIds: [envId],
      personaMode: 'both',
      categories: [
        'permission_sets',
        'profiles',
        'permission_set_groups',
        'user_assignments',
        'object_permissions',
        'field_level_security',
        'system_permissions',
        'record_type_permissions',
        'licenses',
        'roles_public_groups',
      ],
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
    const run = getDb().prepare('SELECT * FROM runs WHERE id = ?').get(runId) as { status: string; org_id: string };
    expect(run.status).toMatch(/Completed/);
    expect(run.org_id).toBe('00D000000000001AAA');
    const ps = getDb().prepare('SELECT COUNT(*) AS c FROM sf_permission_sets WHERE run_id = ?').get(runId) as { c: number };
    expect(ps.c).toBeGreaterThan(0);
    const files = getDb().prepare('SELECT * FROM generated_files WHERE run_id = ?').all(runId) as Array<{ verified: number; kind: string }>;
    expect(files.some((f) => f.kind === 'xlsx' && f.verified === 1)).toBe(true);
    expect(files.some((f) => f.kind === 'csv' && f.verified === 1)).toBe(true);
    const personas = getDb().prepare('SELECT mapping_status FROM personas').all() as Array<{ mapping_status: string }>;
    expect(personas.every((p) => p.mapping_status === 'Proposed' || p.mapping_status === 'Approved')).toBe(true);
  }, 60_000);

  it('limits a scoped run to the selected permission sets AND app objects', async () => {
    const envId = (getDb().prepare('SELECT id FROM environments WHERE alias = ?').get('fixtureSandbox') as { id: string }).id;
    const runId = newId('run_');
    const cfg = runConfigSchema.parse({
      environmentIds: [envId],
      categories: [
        'permission_sets',
        'profiles',
        'permission_set_groups',
        'user_assignments',
        'object_permissions',
        'field_level_security',
        'system_permissions',
        'application_tab_access',
        'sharing_owd_rules',
        'roles_public_groups',
      ],
      includeInactiveUsers: true,
      outputFormat: 'both',
      scope: {
        orgId: '00D000000000001AAA',
        userIds: ['005000000000002AAA'],
        users: [{ id: '005000000000002AAA', name: 'Jordan Chen', username: 'sales.mgr@example.test' }],
        permissionSetIds: ['0PS000000000002AAA'],
        permissionSetNames: ['Sales_Manager_Plus'],
        app: {
          definitionId: '06m000000000001AAA',
          applicationId: '02u000000000001AAA',
          developerName: 'Sales_Console',
          label: 'Sales Console',
          objectApiNames: ['Account'],
          tabNames: ['standard-home', 'standard-Account'],
        },
      },
    });
    getDb()
      .prepare('INSERT INTO runs(id,environment_id,status,config_json,initiator,created_at) VALUES(?,?,?,?,?,?)')
      .run(runId, envId, 'Queued', JSON.stringify(cfg), 'test', nowIso());
    await runExtraction(runId);

    const run = getDb().prepare('SELECT status FROM runs WHERE id = ?').get(runId) as { status: string };
    expect(run.status).toMatch(/Completed/);
    const col = (sql: string) => (getDb().prepare(sql).all(runId) as Array<Record<string, unknown>>).map((r) => Object.values(r)[0]);

    expect(col('SELECT id FROM sf_permission_sets WHERE run_id = ?')).toEqual(['0PS000000000002AAA']);
    expect(col('SELECT id FROM sf_users WHERE run_id = ?')).toEqual(['005000000000002AAA']);
    expect(col('SELECT assignee_id FROM sf_ps_assignments WHERE run_id = ?')).toEqual(['005000000000002AAA']);
    expect(col('SELECT DISTINCT permission_set_id FROM perm_object WHERE run_id = ?')).toEqual(['0PS000000000002AAA']);
    expect(col('SELECT DISTINCT sobject_type FROM perm_object WHERE run_id = ?')).toEqual(['Account']);
    expect(col('SELECT DISTINCT sobject_type FROM perm_field WHERE run_id = ?')).toEqual(['Account']);
    expect(col('SELECT DISTINCT permission_set_id FROM perm_system WHERE run_id = ?')).toEqual(['0PS000000000002AAA']);
    expect(col('SELECT qualified_api_name FROM sharing_owd WHERE run_id = ?')).toEqual(['Account']);
    expect(col('SELECT group_name FROM user_public_groups WHERE run_id = ? ORDER BY group_name')).toEqual([
      'All Staff',
      'Revenue Org',
      'Sales Leadership',
    ]);
    expect(col('SELECT DISTINCT user_id FROM user_public_groups WHERE run_id = ?')).toEqual(['005000000000002AAA']);

    const sea = getDb()
      .prepare('SELECT parent_id, setup_entity_type, setup_entity_name FROM perm_setup_entity WHERE run_id = ? ORDER BY parent_id')
      .all(runId) as Array<{ parent_id: string; setup_entity_type: string; setup_entity_name: string }>;
    expect(sea.every((r) => r.setup_entity_type === 'TabSet')).toBe(true);
    expect(sea.map((r) => r.parent_id)).toEqual(['0PS000000000002AAA', '0PS000000000003AAA']);
    expect(sea[0].setup_entity_name).toBe('App: Sales Console');

    const scope = getDb().prepare('SELECT label, resolved_json FROM run_scope WHERE run_id = ?').get(runId) as {
      label: string;
      resolved_json: string;
    };
    expect(scope.label).toMatch(/^Scoped extraction - not a full org inventory/);
    expect(JSON.parse(scope.resolved_json).unmappedTabs).toEqual(['Home']);

    const cov = getDb().prepare(`SELECT intended_scope FROM category_coverage WHERE run_id = ? AND category = 'object_permissions'`).get(runId) as {
      intended_scope: string;
    };
    expect(cov.intended_scope).toMatch(/within scope only/);

    const files = getDb().prepare('SELECT filename, verified FROM generated_files WHERE run_id = ?').all(runId) as Array<{
      filename: string;
      verified: number;
    }>;
    expect(files.some((f) => f.filename === 'scope.csv' && f.verified === 1)).toBe(true);
    for (const name of ['public_groups.csv', 'public_group_membership.csv']) {
      expect(files.some((f) => f.filename === name && f.verified === 1)).toBe(true);
    }
    const groupsCsv = fs.readFileSync(path.join(runOutputDir(runId), 'public_groups.csv'), 'utf8').slice(1).split('\r\n');
    expect(groupsCsv[0]).toBe('Name,Developer Name,ID,Source Channel,Extraction Status');
    expect(groupsCsv.slice(1, -1).map((l) => l.split(',')[0]).sort()).toEqual(['All Staff', 'Revenue Org', 'Sales Leadership']);

    const fullRun = getDb()
      .prepare(`SELECT id FROM runs WHERE id NOT IN (SELECT run_id FROM run_scope) AND status LIKE 'Completed%' LIMIT 1`)
      .get() as { id: string };
    const cmpId = compareRuns(fullRun.id, runId);
    const mismatch = getDb()
      .prepare(`SELECT difference_status FROM comparison_rows WHERE comparison_id = ? AND category = 'scope'`)
      .get(cmpId) as { difference_status: string } | undefined;
    expect(mismatch?.difference_status).toBe('Scope mismatch');
  }, 60_000);
});
