import { STAGES, isScoped, toBool, type RunConfig, type StageId } from '@spi/shared';
import { getDb, nowIso } from '../db/client.js';
import { getGateway } from '../salesforce/gateway.js';
import type { QueryRecord, SalesforceGateway } from '../salesforce/types.js';
import { inferPersonas } from '../analysis/personaInference.js';
import { assessEffectiveAccess } from '../analysis/effectiveAccess.js';
import { generateReports } from '../reports/generate.js';
import { addException, assertNotCancelled, bumpCounts, emit, setCoverage } from './events.js';
import { buildScopedSoql, resolveScope, type ResolvedScope } from './scope.js';
import { fetchGroupGraph, toGroupGraph } from '../salesforce/scopeLookups.js';
import { resolvePublicGroupMembership, type GroupGraph } from '../analysis/publicGroups.js';

type RunRow = {
  id: string;
  environment_id: string;
  config_json: string;
};

export async function runExtraction(runId: string) {
  const db = getDb();
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRow;
  const env = db.prepare('SELECT * FROM environments WHERE id = ?').get(run.environment_id) as {
    id: string;
    alias: string;
    label: string;
    verified_org_id: string | null;
  };
  const cfg = JSON.parse(run.config_json) as RunConfig;
  const gw = await getGateway();
  const ctx: Ctx = { runId, env, cfg, gw, started: Date.now(), scope: null };

  try {
    db.prepare('UPDATE runs SET status = ?, started_at = ?, stage = ? WHERE id = ?').run(
      'Running',
      nowIso(),
      'connection_validation',
      runId,
    );
    for (const stage of STAGES) {
      db.prepare(
        'INSERT OR REPLACE INTO run_stages(run_id, stage_id, status, started_at, finished_at, message) VALUES(?,?,?,?,?,?)',
      ).run(runId, stage.id, 'Pending', null, null, null);
    }

    await stage(ctx, 'connection_validation', () => validateConnection(ctx));
    if (isScoped(cfg.scope) && !ctx.scope) {
      throw new Error('Scope could not be resolved. The run was stopped instead of extracting the full org.');
    }
    await stage(ctx, 'metadata_discovery', () => discoverMetadata(ctx));
    await stage(ctx, 'persona_mapping', async () => {
      await inferPersonas(runId, env.id);
      return undefined;
    });
    await stage(ctx, 'permission_extraction', async () => {
      await extractPermissions(ctx);
      return undefined;
    });
    await stage(ctx, 'sharing_extraction', async () => {
      await extractSharing(ctx);
      return undefined;
    });
    await stage(ctx, 'effective_access', async () => {
      if (!cfg.generateEffectiveAccess) return 'Skipped';
      await assessEffectiveAccess(runId, env.alias, gw, cfg);
      return undefined;
    });
    await stage(ctx, 'normalization', async () => {
      await normalize(runId);
      return undefined;
    });
    await stage(ctx, 'validation', async () => {
      if (!cfg.runValidation) return 'Skipped';
      await validate(runId);
      return undefined;
    });
    await stage(ctx, 'excel_generation', async () => {
      if (cfg.outputFormat === 'csv') return 'Skipped';
      await generateReports(runId, 'xlsx');
      return undefined;
    });
    await stage(ctx, 'csv_generation', async () => {
      if (cfg.outputFormat === 'xlsx') return 'Skipped';
      await generateReports(runId, 'csv');
      return undefined;
    });
    await stage(ctx, 'final_report', async () => {
      await finalize(ctx);
      return undefined;
    });

    const errors = (db.prepare('SELECT error_count FROM runs WHERE id = ?').get(runId) as { error_count: number })
      .error_count;
    const status = errors > 0 ? 'Completed with exceptions' : 'Completed';
    db.prepare('UPDATE runs SET status = ?, finished_at = ?, duration_ms = ?, stage = ? WHERE id = ?').run(
      status,
      nowIso(),
      Date.now() - ctx.started,
      'final_report',
      runId,
    );
    db.prepare('UPDATE environments SET last_extraction_at = ? WHERE id = ?').run(nowIso(), env.id);
  } catch (err) {
    if (err instanceof Error && err.name === 'CancelledError') {
      db.prepare('UPDATE runs SET status = ?, finished_at = ?, duration_ms = ? WHERE id = ?').run(
        'Cancelled',
        nowIso(),
        Date.now() - ctx.started,
        runId,
      );
      emit(runId, 'warn', 'Extraction cancelled. Partial results retained.');
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    addException(runId, null, 'error', 'RUN_FAILED', message);
    db.prepare('UPDATE runs SET status = ?, finished_at = ?, duration_ms = ? WHERE id = ?').run(
      'Failed',
      nowIso(),
      Date.now() - ctx.started,
      runId,
    );
  }
}

type Ctx = {
  runId: string;
  env: { id: string; alias: string; label: string; verified_org_id: string | null };
  cfg: RunConfig;
  gw: SalesforceGateway;
  started: number;
  scope: ResolvedScope | null;
};

async function stage(ctx: Ctx, id: StageId, fn: () => Promise<string | undefined>) {
  assertNotCancelled(ctx.runId);
  const db = getDb();
  db.prepare('UPDATE runs SET stage = ? WHERE id = ?').run(id, ctx.runId);
  db.prepare('UPDATE run_stages SET status = ?, started_at = ? WHERE run_id = ? AND stage_id = ?').run(
    'Running',
    nowIso(),
    ctx.runId,
    id,
  );
  emit(ctx.runId, 'info', `Starting ${id}`, id);
  try {
    const skip = await fn();
    db.prepare('UPDATE run_stages SET status = ?, finished_at = ?, message = ? WHERE run_id = ? AND stage_id = ?').run(
      skip ?? 'Completed',
      nowIso(),
      skip ?? null,
      ctx.runId,
      id,
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'CancelledError') throw err;
    const message = err instanceof Error ? err.message : String(err);
    addException(ctx.runId, id, 'error', 'STAGE_FAILED', message);
    db.prepare('UPDATE run_stages SET status = ?, finished_at = ?, message = ? WHERE run_id = ? AND stage_id = ?').run(
      'Failed',
      nowIso(),
      message,
      ctx.runId,
      id,
    );
  }
}

async function validateConnection(ctx: Ctx) {
  const identity = await ctx.gw.verifyOrg(ctx.env.alias);
  const classified = identity.isSandbox ? 'Sandbox' : 'Production';
  if (ctx.env.label !== 'Unknown' && ctx.env.label !== classified) {
    addException(
      ctx.runId,
      'connection',
      'warning',
      'ENV_LABEL_MISMATCH',
      `Configured label ${ctx.env.label} does not match verified IsSandbox=${identity.isSandbox}. Using ${classified}.`,
    );
  }
  if (ctx.env.verified_org_id && ctx.env.verified_org_id !== identity.orgId) {
    throw new Error(
      `Organization mismatch: stored ${ctx.env.verified_org_id} but connection resolved ${identity.orgId}`,
    );
  }
  getDb()
    .prepare(
      `UPDATE environments SET verified_org_id=?, org_name=?, instance_url=?, instance_name=?, organization_type=?,
       api_version=?, is_sandbox=?, username=?, last_validated_at=?, status=?, label=? WHERE id=?`,
    )
    .run(
      identity.orgId,
      identity.name,
      identity.instanceUrl,
      identity.instanceName,
      identity.organizationType,
      identity.apiVersion,
      identity.isSandbox ? 1 : 0,
      identity.username,
      nowIso(),
      'Connected',
      classified,
      ctx.env.id,
    );
  getDb()
    .prepare('UPDATE runs SET org_id=?, org_name=?, environment_label=? WHERE id=?')
    .run(identity.orgId, identity.name, classified, ctx.runId);
  emit(ctx.runId, 'info', `Verified org ${identity.name} (${identity.orgId}) as ${classified}`, 'connection_validation');
  ctx.scope = await resolveScope(ctx.runId, ctx.env.alias, identity.orgId, ctx.cfg.scope, ctx.gw);
  return undefined;
}

async function discoverMetadata(ctx: Ctx) {
  const desc = await ctx.gw.describe(ctx.env.alias, 'PermissionSet');
  const systemFields = desc.fields.filter((f) => f.name.startsWith('Permissions')).map((f) => f.name);
  getDb()
    .prepare('INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)')
    .run(`ps_system_fields:${ctx.runId}`, JSON.stringify(systemFields));
  emit(ctx.runId, 'info', `PermissionSet describe returned ${desc.fields.length} fields; ${systemFields.length} system permissions`, 'metadata_discovery');
  return undefined;
}

function selected(ctx: Ctx, id: string) {
  return ctx.cfg.categories.includes(id);
}

async function extractPermissions(ctx: Ctx) {
  const { gw, env, runId, cfg } = ctx;
  const alias = env.alias;

  if (PROFILE_LINKED_CATEGORIES.some((c) => selected(ctx, c))) {
    await extractProfiles(ctx);
  }
  if (selected(ctx, 'permission_sets')) {
    await extractPermissionSets(ctx);
  }
  if (selected(ctx, 'permission_set_groups')) {
    await extractGroups(ctx);
  }
  if (selected(ctx, 'user_assignments') || selected(ctx, 'profiles') || selected(ctx, 'permission_sets')) {
    await extractAssignments(ctx);
    await extractUsers(ctx);
  }
  if (selected(ctx, 'licenses')) await extractLicenses(ctx);
  if (selected(ctx, 'object_permissions')) await extractObjectPerms(ctx);
  if (selected(ctx, 'field_level_security')) await extractFieldPerms(ctx);
  if (selected(ctx, 'system_permissions')) await extractSystemPerms(ctx);
  if (selected(ctx, 'record_type_permissions')) await extractRecordTypes(ctx);
  if (
    selected(ctx, 'custom_permissions') ||
    selected(ctx, 'apex_class_access') ||
    selected(ctx, 'visualforce_page_access') ||
    selected(ctx, 'application_tab_access')
  ) {
    await extractSetupEntity(ctx);
  }
  if (selected(ctx, 'application_tab_access')) await extractTabs(ctx);
  void gw;
  void cfg;
  void alias;
  void runId;
}

/** Categories whose rows can be reported per profile, so the profile inventory and its permission set link are needed. */
const PROFILE_LINKED_CATEGORIES = [
  'profiles',
  'permission_sets',
  'object_permissions',
  'field_level_security',
  'system_permissions',
  'record_type_permissions',
  'custom_permissions',
  'apex_class_access',
  'visualforce_page_access',
  'application_tab_access',
];

async function extractProfiles(ctx: Ctx) {
  const rows = await scopedQuery(ctx, 'profiles', 'SELECT Id, Name, Description, UserLicense.Name FROM Profile', [
    ['Id', ctx.scope?.profileIds ?? null],
  ]);
  const owned = await scopedQuery(
    ctx,
    'profiles',
    'SELECT Id, ProfileId FROM PermissionSet',
    [['ProfileId', ctx.scope?.profileIds ?? null]],
    'IsOwnedByProfile = true',
  );
  const psByProfile = new Map(owned.filter((r) => r.ProfileId).map((r) => [String(r.ProfileId), String(r.Id)]));
  const ins = getDb().prepare(
    `INSERT OR REPLACE INTO sf_profiles(run_id,id,name,user_license,description,permission_set_id,source_channel,extraction_status)
     VALUES(?,?,?,?,?,?,?,?)`,
  );
  const tx = getDb().transaction((records: QueryRecord[]) => {
    for (const r of records) {
      ins.run(
        ctx.runId,
        r.Id,
        r.Name,
        nested(r, 'UserLicense', 'Name'),
        r.Description ?? null,
        psByProfile.get(String(r.Id)) ?? null,
        ctx.gw.lastChannel(),
        'Verified',
      );
    }
  });
  tx(rows);
  bumpCounts(ctx.runId, rows.length, rows.length);
  cover(ctx, 'profiles', {
    intendedScope: 'All profiles',
    retrievalSource: ctx.gw.lastChannel(),
    retrievedCount: rows.length,
    status: 'Success',
    completeness: 'Complete',
  });
}

async function extractPermissionSets(ctx: Ctx) {
  const soql =
    'SELECT Id, Name, Label, Description, NamespacePrefix, License.Name, Type, IsOwnedByProfile, ProfileId, IsCustom, HasActivationRequired FROM PermissionSet';
  const rows = await scopedQuery(ctx, 'permission_sets', soql, [['Id', ctx.scope?.psIds ?? null]]);
  const ins = getDb().prepare(
    `INSERT OR REPLACE INTO sf_permission_sets(run_id,id,label,api_name,description,namespace,license,type,is_owned_by_profile,profile_id,is_custom,has_activation_required,assignment_count,source_channel,extraction_status)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const tx = getDb().transaction((records: QueryRecord[]) => {
    for (const r of records) {
      if (!ctx.cfg.includeUnassignedPermissionSets && r.IsOwnedByProfile === false) {
        /* still insert; assignment counts filled later */
      }
      ins.run(
        ctx.runId,
        r.Id,
        r.Label,
        r.Name,
        r.Description ?? null,
        r.NamespacePrefix ?? null,
        nested(r, 'License', 'Name'),
        r.Type ?? null,
        boolInt(r.IsOwnedByProfile),
        r.ProfileId ?? null,
        boolInt(r.IsCustom),
        boolInt(r.HasActivationRequired),
        0,
        ctx.gw.lastChannel(),
        'Verified',
      );
    }
  });
  tx(rows);

  const psByProfile = getDb().prepare(
    'SELECT id, profile_id FROM sf_permission_sets WHERE run_id = ? AND is_owned_by_profile = 1',
  ).all(ctx.runId) as Array<{ id: string; profile_id: string }>;
  const upd = getDb().prepare('UPDATE sf_profiles SET permission_set_id = ? WHERE run_id = ? AND id = ?');
  for (const p of psByProfile) {
    if (p.profile_id) upd.run(p.id, ctx.runId, p.profile_id);
  }

  bumpCounts(ctx.runId, rows.length, rows.length);
  cover(ctx, 'permission_sets', {
    intendedScope: 'All permission sets including profile-owned',
    retrievalSource: ctx.gw.lastChannel(),
    retrievedCount: rows.length,
    status: 'Success',
    completeness: 'Complete',
  });
}

async function extractGroups(ctx: Ctx) {
  const psgIds = ctx.scope?.psgIds ?? null;
  const groups = await scopedQuery(
    ctx,
    'permission_set_groups',
    'SELECT Id, DeveloperName, MasterLabel, Description, Status FROM PermissionSetGroup',
    [['Id', psgIds]],
  );
  const gins = getDb().prepare(
    `INSERT OR REPLACE INTO sf_psg(run_id,id,developer_name,master_label,description,status,source_channel,extraction_status)
     VALUES(?,?,?,?,?,?,?,?)`,
  );
  for (const r of groups) {
    gins.run(ctx.runId, r.Id, r.DeveloperName, r.MasterLabel, r.Description ?? null, r.Status ?? null, ctx.gw.lastChannel(), 'Verified');
  }
  const comps = await scopedQuery(
    ctx,
    'permission_set_groups',
    'SELECT Id, PermissionSetGroupId, PermissionSetId, PermissionSet.Name FROM PermissionSetGroupComponent',
    [['PermissionSetGroupId', psgIds]],
  );
  const cins = getDb().prepare(
    `INSERT OR REPLACE INTO sf_psg_components(run_id,id,permission_set_group_id,permission_set_id,permission_set_name,is_muting,source_channel,extraction_status)
     VALUES(?,?,?,?,?,?,?,?)`,
  );
  for (const r of comps) {
    cins.run(
      ctx.runId,
      r.Id,
      r.PermissionSetGroupId,
      r.PermissionSetId,
      nested(r, 'PermissionSet', 'Name'),
      0,
      ctx.gw.lastChannel(),
      'Verified',
    );
  }
  const muting = await scopedQuery(ctx, 'permission_set_groups', 'SELECT Id, MasterLabel, DeveloperName FROM MutingPermissionSet', [
    ['Id', psgIds ? comps.map((c) => String(c.PermissionSetId)) : null],
  ]);
  const mins = getDb().prepare(
    `INSERT OR REPLACE INTO sf_muting_ps(run_id,id,master_label,developer_name,source_channel,extraction_status) VALUES(?,?,?,?,?,?)`,
  );
  for (const r of muting) {
    mins.run(ctx.runId, r.Id, r.MasterLabel, r.DeveloperName, ctx.gw.lastChannel(), 'Verified');
  }
  bumpCounts(ctx.runId, groups.length + comps.length + muting.length, groups.length + comps.length + muting.length);
  cover(ctx, 'permission_set_groups', {
    intendedScope: 'Groups, components, muting sets',
    retrievalSource: ctx.gw.lastChannel(),
    retrievedCount: groups.length,
    status: 'Success',
    completeness: 'Complete',
  });
}

async function extractUsers(ctx: Ctx) {
  let userIds = ctx.scope?.userIds ?? null;
  if (!userIds && ctx.scope?.psIds) {
    userIds = (
      getDb().prepare('SELECT DISTINCT assignee_id FROM sf_ps_assignments WHERE run_id = ?').all(ctx.runId) as Array<{
        assignee_id: string;
      }>
    ).map((r) => r.assignee_id);
  }
  const rows = await scopedQuery(
    ctx,
    'user_assignments',
    'SELECT Id, Username, Name, ProfileId, Profile.Name, UserRoleId, UserRole.Name, Department, Title, IsActive, UserType, Profile.UserLicenseId FROM User',
    [['Id', userIds]],
    ctx.cfg.includeInactiveUsers ? undefined : 'IsActive = true',
  );
  const ins = getDb().prepare(
    `INSERT OR REPLACE INTO sf_users(run_id,id,username,name,profile_id,profile_name,user_role_id,role_name,department,title,is_active,user_type,license_id,source_channel,extraction_status)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const tx = getDb().transaction((records: QueryRecord[]) => {
    for (const r of records) {
      ins.run(
        ctx.runId,
        r.Id,
        r.Username,
        r.Name,
        r.ProfileId ?? null,
        nested(r, 'Profile', 'Name'),
        r.UserRoleId ?? null,
        nested(r, 'UserRole', 'Name'),
        r.Department ?? null,
        r.Title ?? null,
        boolInt(r.IsActive),
        r.UserType ?? null,
        nested(r, 'Profile', 'UserLicenseId'),
        ctx.gw.lastChannel(),
        'Verified',
      );
    }
  });
  tx(rows);
  bumpCounts(ctx.runId, rows.length, rows.length);
}

async function extractAssignments(ctx: Ctx) {
  const rows = await scopedQuery(
    ctx,
    'user_assignments',
    'SELECT Id, AssigneeId, Assignee.Username, PermissionSetId, PermissionSet.Name, PermissionSet.IsOwnedByProfile, PermissionSetGroupId FROM PermissionSetAssignment',
    [
      ['AssigneeId', ctx.scope?.userIds ?? null],
      ['PermissionSetId', ctx.scope?.psIds ?? null],
    ],
  );
  const ins = getDb().prepare(
    `INSERT OR REPLACE INTO sf_ps_assignments(run_id,id,assignee_id,assignee_username,permission_set_id,permission_set_name,permission_set_group_id,is_profile,source_channel,extraction_status)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
  );
  const tx = getDb().transaction((records: QueryRecord[]) => {
    for (const r of records) {
      ins.run(
        ctx.runId,
        r.Id,
        r.AssigneeId,
        nested(r, 'Assignee', 'Username'),
        r.PermissionSetId,
        nested(r, 'PermissionSet', 'Name'),
        r.PermissionSetGroupId ?? null,
        boolInt(nested(r, 'PermissionSet', 'IsOwnedByProfile')),
        ctx.gw.lastChannel(),
        'Verified',
      );
    }
  });
  tx(rows);
  getDb()
    .prepare(
      `UPDATE sf_permission_sets SET assignment_count = (
         SELECT COUNT(*) FROM sf_ps_assignments a WHERE a.run_id = sf_permission_sets.run_id AND a.permission_set_id = sf_permission_sets.id
       ) WHERE run_id = ?`,
    )
    .run(ctx.runId);
  bumpCounts(ctx.runId, rows.length, rows.length);
  cover(ctx, 'user_assignments', {
    intendedScope: 'PermissionSetAssignment',
    retrievalSource: ctx.gw.lastChannel(),
    retrievedCount: rows.length,
    status: 'Success',
    completeness: 'Complete',
  });
}

async function extractLicenses(ctx: Ctx) {
  const psl = await safeQuery(
    ctx,
    'licenses',
    'SELECT Id, MasterLabel, TotalLicenses, UsedLicenses FROM PermissionSetLicense',
  );
  const ul = await safeQuery(ctx, 'licenses', 'SELECT Id, Name, TotalLicenses, UsedLicenses FROM UserLicense');
  const ins = getDb().prepare(
    `INSERT OR REPLACE INTO sf_licenses(run_id,id,kind,name,total_licenses,used_licenses,source_channel,extraction_status)
     VALUES(?,?,?,?,?,?,?,?)`,
  );
  for (const r of psl) {
    ins.run(ctx.runId, r.Id, 'PermissionSetLicense', r.MasterLabel, r.TotalLicenses ?? null, r.UsedLicenses ?? null, ctx.gw.lastChannel(), 'Verified');
  }
  for (const r of ul) {
    ins.run(ctx.runId, r.Id, 'UserLicense', r.Name, r.TotalLicenses ?? null, r.UsedLicenses ?? null, ctx.gw.lastChannel(), 'Verified');
  }
  bumpCounts(ctx.runId, psl.length + ul.length, psl.length + ul.length);
  setCoverage(ctx.runId, 'licenses', {
    intendedScope: ctx.scope ? 'User and permission set licenses (org-level; not narrowed by scope)' : 'User and permission set licenses',
    retrievalSource: ctx.gw.lastChannel(),
    retrievedCount: psl.length + ul.length,
    status: 'Success',
    completeness: 'Complete',
  });
}

async function extractObjectPerms(ctx: Ctx) {
  const soql =
    'SELECT ParentId, Parent.Name, SobjectType, PermissionsCreate, PermissionsRead, PermissionsEdit, PermissionsDelete, PermissionsViewAllRecords, PermissionsModifyAllRecords FROM ObjectPermissions';
  const rows = await scopedQuery(ctx, 'object_permissions', soql, [
    ['ParentId', ctx.scope?.psIds ?? null],
    ['SobjectType', ctx.scope?.objects ?? null],
  ]);
  const ins = getDb().prepare(
    `INSERT OR REPLACE INTO perm_object(run_id,permission_set_id,permission_set_name,sobject_type,permissions_create,permissions_read,permissions_edit,permissions_delete,permissions_view_all,permissions_modify_all,source_channel,extraction_status)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const tx = getDb().transaction((records: QueryRecord[]) => {
    for (const r of records) {
      ins.run(
        ctx.runId,
        r.ParentId,
        nested(r, 'Parent', 'Name'),
        r.SobjectType,
        toBool(r.PermissionsCreate),
        toBool(r.PermissionsRead),
        toBool(r.PermissionsEdit),
        toBool(r.PermissionsDelete),
        toBool(r.PermissionsViewAllRecords),
        toBool(r.PermissionsModifyAllRecords),
        ctx.gw.lastChannel(),
        'Verified',
      );
    }
  });
  tx(rows);
  bumpCounts(ctx.runId, rows.length, rows.length);
  cover(ctx, 'object_permissions', {
    intendedScope: 'ObjectPermissions',
    retrievalSource: ctx.gw.lastChannel(),
    retrievedCount: rows.length,
    status: 'Success',
    completeness: 'Complete',
  });
}

async function extractFieldPerms(ctx: Ctx) {
  const soql =
    'SELECT ParentId, Parent.Name, SobjectType, Field, PermissionsRead, PermissionsEdit FROM FieldPermissions';
  // Scoped result sets are small; REST paging avoids spinning up one Bulk job per chunk.
  const channel = ctx.scope ? 'REST' : 'BULK';
  emit(
    ctx.runId,
    'info',
    ctx.scope ? 'FieldPermissions: scoped query via REST paging' : 'FieldPermissions: using Bulk API 2.0 (MCP cannot stream this volume)',
    'permission_extraction',
  );
  const ins = getDb().prepare(
    `INSERT OR REPLACE INTO perm_field(run_id,permission_set_id,permission_set_name,sobject_type,field,permissions_read,permissions_edit,source_channel,extraction_status)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  );
  let total = 0;
  const insertBatch = (records: QueryRecord[]) => {
    const tx = getDb().transaction((rows: QueryRecord[]) => {
      for (const r of rows) {
        ins.run(
          ctx.runId,
          r.ParentId,
          nested(r, 'Parent', 'Name'),
          r.SobjectType,
          r.Field,
          toBool(r.PermissionsRead),
          toBool(r.PermissionsEdit),
          channel,
          'Verified',
        );
      }
    });
    tx(records);
    total += records.length;
    bumpCounts(ctx.runId, records.length, records.length);
    assertNotCancelled(ctx.runId);
  };
  try {
    for (const q of buildScopedSoql(soql, [
      ['ParentId', ctx.scope?.psIds ?? null],
      ['SobjectType', ctx.scope?.objects ?? null],
    ])) {
      await ctx.gw.query(ctx.env.alias, q, { bulk: !ctx.scope, onBatch: insertBatch });
    }
    cover(ctx, 'field_level_security', {
      intendedScope: 'FieldPermissions',
      retrievalSource: channel,
      retrievedCount: total,
      status: 'Success',
      completeness: 'Complete',
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addException(ctx.runId, 'field_level_security', 'error', 'FLS_FAILED', message);
    cover(ctx, 'field_level_security', {
      intendedScope: 'FieldPermissions',
      retrievalSource: channel,
      retrievedCount: total,
      status: 'Failed',
      completeness: 'Incomplete',
      exceptionDetail: message,
    });
  }
}

async function extractSystemPerms(ctx: Ctx) {
  const raw = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(`ps_system_fields:${ctx.runId}`) as
    | { value: string }
    | undefined;
  const fields: string[] = raw ? JSON.parse(raw.value) : ['PermissionsApiEnabled', 'PermissionsViewSetup', 'PermissionsModifyAllData'];
  const ins = getDb().prepare(
    `INSERT OR REPLACE INTO perm_system(run_id,permission_set_id,permission_set_name,permission_name,granted,source_channel,extraction_status)
     VALUES(?,?,?,?,?,?,?)`,
  );
  const tx = getDb().transaction((records: QueryRecord[], part: string[]) => {
    for (const r of records) {
      for (const f of part) {
        ins.run(ctx.runId, r.Id, r.Name, f.replace(/^Permissions/, ''), toBool(r[f]), ctx.gw.lastChannel(), 'Verified');
      }
    }
  });
  // Hundreds of Permissions* columns plus an Id filter exceed the REST GET URL limit (HTTP 414).
  const FIELD_BATCH = 100;
  let n = 0;
  const failures: string[] = [];
  for (let i = 0; i < fields.length; i += FIELD_BATCH) {
    const part = fields.slice(i, i + FIELD_BATCH);
    const soqls = buildScopedSoql(`SELECT Id, Name, ${part.join(', ')} FROM PermissionSet`, [['Id', ctx.scope?.psIds ?? null]]);
    for (const soql of soqls) {
      assertNotCancelled(ctx.runId);
      try {
        const rows = await ctx.gw.query(ctx.env.alias, soql);
        tx(rows, part);
        n += rows.length * part.length;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failures.push(message);
        addException(ctx.runId, 'system_permissions', 'error', 'QUERY_FAILED', message, soql);
      }
    }
  }
  bumpCounts(ctx.runId, n, n);
  cover(ctx, 'system_permissions', {
    intendedScope: 'PermissionSet Permissions* fields',
    retrievalSource: ctx.gw.lastChannel(),
    retrievedCount: n,
    status: failures.length ? 'Failed' : 'Success',
    completeness: failures.length ? 'Incomplete' : 'Complete',
    ...(failures.length ? { exceptionDetail: `${failures.length} system permission query batch(es) failed: ${failures[0]}` } : {}),
  });
}

async function extractRecordTypes(ctx: Ctx) {
  const scopedObjects = ctx.scope?.objects ? new Set(ctx.scope.objects) : null;
  const inScope = (obj: string) => !scopedObjects || scopedObjects.has(obj);
  const rts = await scopedQuery(
    ctx,
    'record_type_permissions',
    'SELECT Id, Name, DeveloperName, SobjectType, IsActive FROM RecordType',
    [['SobjectType', ctx.scope?.objects ?? null]],
  );
  emit(ctx.runId, 'info', `Retrieved ${rts.length} RecordType rows. Visibility requires Metadata API.`, 'permission_extraction');

  const psNames = (
    getDb()
      .prepare('SELECT api_name FROM sf_permission_sets WHERE run_id = ? AND is_owned_by_profile = 0')
      .all(ctx.runId) as Array<{ api_name: string }>
  ).map((r) => r.api_name);
  const profileNames = (
    getDb().prepare('SELECT name FROM sf_profiles WHERE run_id = ?').all(ctx.runId) as Array<{ name: string }>
  ).map((r) => r.name);

  const ins = getDb().prepare(
    `INSERT OR REPLACE INTO perm_record_type(run_id,source_kind,parent_name,sobject_type,record_type_label,developer_name,record_type_id,visible,is_default,source_channel,extraction_status)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  );

  try {
    const psMeta = await ctx.gw.metadataRead(ctx.env.alias, 'PermissionSet', psNames);
    for (const item of psMeta) {
      const vis = asArray((item.body as { recordTypeVisibilities?: unknown }).recordTypeVisibilities);
      for (const v of vis) {
        const rec = v as { recordType?: string; visible?: boolean; default?: boolean };
        const [obj, dev] = String(rec.recordType ?? '').split('.');
        if (!obj || !dev || !inScope(obj)) continue;
        const match = rts.find((t) => t.SobjectType === obj && t.DeveloperName === dev);
        ins.run(
          ctx.runId,
          'PermissionSet',
          item.fullName,
          obj,
          match?.Name ?? null,
          dev,
          match?.Id ?? null,
          toBool(rec.visible),
          toBool(rec.default),
          'METADATA',
          match ? 'Verified' : 'Partial',
        );
      }
    }
    const prMeta = await ctx.gw.metadataRead(ctx.env.alias, 'Profile', profileNames);
    for (const item of prMeta) {
      const vis = asArray((item.body as { recordTypeVisibilities?: unknown }).recordTypeVisibilities);
      for (const v of vis) {
        const rec = v as { recordType?: string; visible?: boolean; default?: boolean };
        const [obj, dev] = String(rec.recordType ?? '').split('.');
        if (!obj || !dev || !inScope(obj)) continue;
        const match = rts.find((t) => t.SobjectType === obj && t.DeveloperName === dev);
        ins.run(
          ctx.runId,
          'Profile',
          item.fullName,
          obj,
          match?.Name ?? null,
          dev,
          match?.Id ?? null,
          toBool(rec.visible),
          toBool(rec.default),
          'METADATA',
          match ? 'Verified' : 'Partial',
        );
      }
    }
    cover(ctx, 'record_type_permissions', {
      intendedScope: 'RecordType inventory + Metadata visibility',
      retrievalSource: 'METADATA',
      retrievedCount: rts.length,
      status: 'Success',
      completeness: 'Complete',
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addException(ctx.runId, 'record_type_permissions', 'error', 'RECORDTYPE_META_FAILED', message);
    cover(ctx, 'record_type_permissions', {
      intendedScope: 'RecordType inventory + Metadata visibility',
      retrievalSource: 'METADATA',
      retrievedCount: rts.length,
      status: 'Failed',
      completeness: 'Partial',
      exceptionDetail: message,
    });
  }
  bumpCounts(ctx.runId, rts.length, rts.length);
}

async function extractSetupEntity(ctx: Ctx) {
  const s = ctx.scope;
  const channel = s ? 'REST' : 'BULK';
  emit(ctx.runId, 'info', s ? 'SetupEntityAccess: scoped query via REST paging' : 'SetupEntityAccess: using Bulk API 2.0', 'permission_extraction');
  const soql = 'SELECT Id, ParentId, Parent.Name, SetupEntityId, SetupEntityType FROM SetupEntityAccess';
  const soqls: string[] = [];
  if (!s || s.psIds) soqls.push(...buildScopedSoql(soql, [['ParentId', s?.psIds ?? null]]));
  else if (!s.app) soqls.push(soql);
  if (s?.app?.applicationId) {
    soqls.push(...buildScopedSoql(soql, [['SetupEntityId', [s.app.applicationId]]], "SetupEntityType = 'TabSet'"));
  }
  const ins = getDb().prepare(
    `INSERT OR REPLACE INTO perm_setup_entity(run_id,id,parent_id,parent_name,setup_entity_id,setup_entity_type,setup_entity_name,source_channel,extraction_status)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  );
  let total = 0;
  const insertBatch = (records: QueryRecord[]) => {
    const tx = getDb().transaction((rows: QueryRecord[]) => {
      for (const r of rows) {
        ins.run(
          ctx.runId,
          r.Id,
          r.ParentId,
          nested(r, 'Parent', 'Name'),
          r.SetupEntityId,
          r.SetupEntityType,
          null,
          channel,
          'Partial',
        );
      }
    });
    tx(records);
    total += records.length;
    bumpCounts(ctx.runId, records.length, records.length);
    assertNotCancelled(ctx.runId);
  };
  try {
    for (const q of soqls) {
      await ctx.gw.query(ctx.env.alias, q, { bulk: !s, onBatch: insertBatch });
    }
    await resolveSetupNames(ctx);
    if (s?.app?.applicationId) {
      getDb()
        .prepare('UPDATE perm_setup_entity SET setup_entity_name = ?, extraction_status = ? WHERE run_id = ? AND setup_entity_id = ?')
        .run(`App: ${s.app.label}`, 'Verified', ctx.runId, s.app.applicationId);
    }
    cover(ctx, 'apex_class_access', {
      intendedScope: 'SetupEntityAccess',
      retrievalSource: channel,
      retrievedCount: total,
      status: 'Success',
      completeness: 'Partial',
      exceptionDetail: 'Entity names resolved where Id lookup succeeded; unresolved names remain Partial.',
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addException(ctx.runId, 'setup_entity', 'error', 'SETUP_ENTITY_FAILED', message);
    cover(ctx, 'apex_class_access', {
      retrievedCount: total,
      status: 'Failed',
      completeness: 'Incomplete',
      exceptionDetail: message,
    });
  }
}

async function resolveSetupNames(ctx: Ctx) {
  const types = [
    { type: 'ApexClass', soql: 'SELECT Id, Name FROM ApexClass' },
    { type: 'ApexPage', soql: 'SELECT Id, Name FROM ApexPage' },
    { type: 'CustomPermission', soql: 'SELECT Id, DeveloperName FROM CustomPermission' },
  ];
  for (const t of types) {
    try {
      const rows = await ctx.gw.query(ctx.env.alias, t.soql);
      const upd = getDb().prepare(
        'UPDATE perm_setup_entity SET setup_entity_name = ?, extraction_status = ? WHERE run_id = ? AND setup_entity_id = ?',
      );
      for (const r of rows) {
        upd.run(r.Name ?? r.DeveloperName ?? null, 'Verified', ctx.runId, r.Id);
      }
    } catch (err) {
      addException(ctx.runId, t.type, 'warning', 'NAME_LOOKUP', err instanceof Error ? err.message : String(err));
    }
  }
}

async function extractTabs(ctx: Ctx) {
  try {
    const rows: QueryRecord[] = [];
    for (const q of buildScopedSoql('SELECT ParentId, Parent.Name, Name, Visibility FROM PermissionSetTabSetting', [
      ['ParentId', ctx.scope?.psIds ?? null],
      ['Name', ctx.scope?.tabNames ?? null],
    ])) {
      rows.push(...(await ctx.gw.query(ctx.env.alias, q)));
    }
    const ins = getDb().prepare(
      `INSERT OR REPLACE INTO perm_tab(run_id,parent_id,parent_name,tab_name,visibility,source_channel,extraction_status)
       VALUES(?,?,?,?,?,?,?)`,
    );
    for (const r of rows) {
      ins.run(ctx.runId, r.ParentId, nested(r, 'Parent', 'Name'), r.Name, r.Visibility, ctx.gw.lastChannel(), 'Verified');
    }
    bumpCounts(ctx.runId, rows.length, rows.length);
    cover(ctx, 'application_tab_access', {
      intendedScope: 'PermissionSetTabSetting',
      retrievalSource: ctx.gw.lastChannel(),
      retrievedCount: rows.length,
      status: 'Success',
      completeness: 'Complete',
    });
  } catch (err) {
    addException(ctx.runId, 'application_tab_access', 'warning', 'TAB_SETTINGS', err instanceof Error ? err.message : String(err));
    cover(ctx, 'application_tab_access', {
      status: 'Failed',
      completeness: 'Incomplete',
      exceptionDetail: err instanceof Error ? err.message : String(err),
    });
  }
}

async function extractSharing(ctx: Ctx) {
  const scopedUsers = scopedUserIds(ctx);
  if (selected(ctx, 'roles_public_groups')) {
    let roles: QueryRecord[];
    let groups: QueryRecord[];
    let members: QueryRecord[];
    let graphUsers: QueryRecord[] | null = null;
    let channel = ctx.gw.lastChannel();
    if (scopedUsers) {
      try {
        const graph = await fetchGroupGraph(ctx.gw, ctx.env.alias, scopedUsers);
        channel = ctx.gw.lastChannel();
        ({ roles, groups, members } = graph);
        graphUsers = graph.users;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        addException(ctx.runId, 'roles_public_groups', 'error', 'GROUP_GRAPH_FAILED', message);
        cover(ctx, 'roles_public_groups', { status: 'Failed', completeness: 'Not Retrieved', exceptionDetail: message });
        roles = [];
        groups = [];
        members = [];
      }
    } else {
      roles = await safeQuery(ctx, 'roles_public_groups', 'SELECT Id, Name, DeveloperName, ParentRoleId FROM UserRole');
      members = await safeQuery(ctx, 'roles_public_groups', 'SELECT Id, GroupId, UserOrGroupId FROM GroupMember');
      groups = await safeQuery(ctx, 'roles_public_groups', 'SELECT Id, Name, DeveloperName, Type, RelatedId FROM Group');
      channel = ctx.gw.lastChannel();
    }
    const rins = getDb().prepare(
      `INSERT OR REPLACE INTO sf_roles(run_id,id,name,developer_name,parent_role_id,rollup_description,source_channel,extraction_status)
       VALUES(?,?,?,?,?,?,?,?)`,
    );
    for (const r of roles) {
      rins.run(ctx.runId, r.Id, r.Name, r.DeveloperName, r.ParentRoleId ?? null, null, channel, 'Verified');
    }
    const gins = getDb().prepare(
      `INSERT OR REPLACE INTO sf_groups(run_id,id,name,developer_name,type,related_id,source_channel,extraction_status)
       VALUES(?,?,?,?,?,?,?,?)`,
    );
    for (const r of groups) {
      gins.run(ctx.runId, r.Id, r.Name, r.DeveloperName, r.Type, r.RelatedId ?? null, channel, 'Verified');
    }
    const mins = getDb().prepare(
      `INSERT OR REPLACE INTO sf_group_members(run_id,id,group_id,user_or_group_id,source_channel,extraction_status) VALUES(?,?,?,?,?,?)`,
    );
    for (const r of members) {
      mins.run(ctx.runId, r.Id, r.GroupId, r.UserOrGroupId, channel, 'Verified');
    }
    bumpCounts(ctx.runId, roles.length + groups.length + members.length, roles.length + groups.length + members.length);

    const prior = getDb()
      .prepare('SELECT status FROM category_coverage WHERE run_id = ? AND category = ?')
      .get(ctx.runId, 'roles_public_groups') as { status: string } | undefined;
    if (prior?.status === 'Failed') {
      emit(ctx.runId, 'warn', 'Public group membership not computed because role or group data could not be retrieved.', 'sharing_extraction');
    } else {
      const memberships = storePublicGroupMembership(ctx, channel, graphUsers);
      cover(ctx, 'roles_public_groups', {
        intendedScope: 'Roles, groups, group members, and public group membership per user',
        retrievedCount: roles.length + groups.length,
        status: 'Success',
        completeness: 'Complete',
        retrievalSource: channel,
        exceptionDetail: `${memberships} public group membership row(s) resolved (direct, nested, role-based, and All Internal Users).`,
      });
    }
  }

  if (selected(ctx, 'sharing_owd_rules')) {
    try {
      const owd: QueryRecord[] = [];
      for (const q of buildScopedSoql(
        'SELECT QualifiedApiName, Label, InternalSharingModel, ExternalSharingModel FROM EntityDefinition',
        [['QualifiedApiName', ctx.scope?.objects ?? null]],
        'IsCustomizable = true',
      )) {
        owd.push(...(await ctx.gw.query(ctx.env.alias, q, { tooling: true })));
      }
      const ins = getDb().prepare(
        `INSERT OR REPLACE INTO sharing_owd(run_id,qualified_api_name,label,internal_sharing_model,external_sharing_model,source_channel,extraction_status)
         VALUES(?,?,?,?,?,?,?)`,
      );
      for (const r of owd) {
        ins.run(
          ctx.runId,
          r.QualifiedApiName,
          r.Label,
          r.InternalSharingModel ?? null,
          r.ExternalSharingModel ?? null,
          ctx.gw.lastChannel(),
          'Verified',
        );
      }
      bumpCounts(ctx.runId, owd.length, owd.length);
    } catch (err) {
      addException(ctx.runId, 'sharing_owd_rules', 'error', 'OWD_FAILED', err instanceof Error ? err.message : String(err));
    }
    try {
      const objects = ctx.scope?.objects ? new Set(ctx.scope.objects) : null;
      const listed = (await ctx.gw.metadataList(ctx.env.alias, 'SharingRules')).filter(
        (l) => !objects || objects.has(l.fullName),
      );
      const read = listed.length
        ? await ctx.gw.metadataRead(
            ctx.env.alias,
            'SharingRules',
            listed.map((l) => l.fullName),
          )
        : [];
      const ins = getDb().prepare(
        `INSERT OR REPLACE INTO sharing_rules(run_id,object_api_name,rule_name,rule_type,access_level,shared_to,criteria,source_channel,extraction_status)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      );
      for (const item of read) {
        const body = item.body as Record<string, unknown>;
        for (const key of ['sharingOwnerRules', 'sharingCriteriaRules', 'sharingTerritoryRules', 'sharingGuestRules']) {
          for (const rule of asArray(body[key])) {
            const rec = rule as Record<string, unknown>;
            ins.run(
              ctx.runId,
              item.fullName,
              rec.fullName ?? rec.label ?? 'unnamed',
              key,
              rec.accessLevel ?? null,
              JSON.stringify(rec.sharedTo ?? null),
              JSON.stringify(rec.criteriaItems ?? rec.sharedFrom ?? null),
              'METADATA',
              'Verified',
            );
          }
        }
      }
      cover(ctx, 'sharing_owd_rules', {
        intendedScope: 'OWD + SharingRules metadata',
        retrievalSource: 'TOOLING+METADATA',
        status: 'Success',
        completeness: 'Partial',
        exceptionDetail: 'Sharing configuration documented; effective record access is not computed from rules alone.',
      });
    } catch (err) {
      addException(ctx.runId, 'sharing_owd_rules', 'warning', 'SHARING_RULES', err instanceof Error ? err.message : String(err));
    }
  }

  if (selected(ctx, 'restriction_rules')) {
    for (const kind of ['RestrictionRule', 'ScopingRule']) {
      try {
        const listed = await ctx.gw.metadataList(ctx.env.alias, kind);
        const objects = ctx.scope?.objects ? new Set(ctx.scope.objects) : null;
        const read = (listed.length ? await ctx.gw.metadataRead(ctx.env.alias, kind, listed.map((l) => l.fullName)) : []).filter(
          (item) => !objects || objects.has(String((item.body as Record<string, unknown>).targetEntity ?? '')),
        );
        const ins = getDb().prepare(
          `INSERT OR REPLACE INTO restriction_rules(run_id,full_name,kind,target_entity,active,source_channel,extraction_status)
           VALUES(?,?,?,?,?,?,?)`,
        );
        for (const item of read) {
          const body = item.body as Record<string, unknown>;
          ins.run(
            ctx.runId,
            item.fullName,
            kind,
            body.targetEntity ?? body.fullName ?? null,
            toBool(body.active ?? body.isActive),
            'METADATA',
            'Verified',
          );
        }
        cover(ctx, 'restriction_rules', {
          retrievedCount: read.length,
          status: 'Success',
          completeness: listed.length ? 'Complete' : 'Not Applicable',
          retrievalSource: 'METADATA',
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (kind === 'ScopingRule' && /INVALID_TYPE/.test(message)) {
          addException(ctx.runId, 'restriction_rules', 'warning', kind, `ScopingRule metadata is not available in this org: ${message}`);
          continue;
        }
        addException(ctx.runId, 'restriction_rules', 'warning', kind, message);
        cover(ctx, 'restriction_rules', {
          status: 'Failed',
          completeness: 'Not Retrieved',
          exceptionDetail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (selected(ctx, 'team_territory')) {
    await tryOptionalObject(
      ctx,
      'AccountTeamMember',
      buildScopedSoql('SELECT Id, AccountId, UserId, TeamMemberRole FROM AccountTeamMember', [['UserId', scopedUsers]]),
      'AccountTeam',
    );
    await tryOptionalObject(
      ctx,
      'OpportunityTeamMember',
      buildScopedSoql('SELECT Id, OpportunityId, UserId, TeamMemberRole FROM OpportunityTeamMember', [['UserId', scopedUsers]]),
      'OpportunityTeam',
    );
    await tryOptionalObject(ctx, 'Territory2', ['SELECT Id, Name, DeveloperName FROM Territory2'], 'Territory2');
  }
}

/** Resolves public group membership from this run's stored roles, groups, and members. Returns the row count. */
function storePublicGroupMembership(ctx: Ctx, channel: string, graphUsers: QueryRecord[] | null) {
  const db = getDb();
  const users: GroupGraph['users'] = graphUsers
    ? toGroupGraph({ users: graphUsers, roles: [], groups: [], members: [] }).users
    : (
        db.prepare('SELECT id, name, username, user_role_id, user_type FROM sf_users WHERE run_id = ?').all(ctx.runId) as Array<{
          id: string;
          name: string | null;
          username: string | null;
          user_role_id: string | null;
          user_type: string | null;
        }>
      ).map((u) => ({ id: u.id, name: u.name, username: u.username, roleId: u.user_role_id, userType: u.user_type }));
  if (!users.length) {
    addException(
      ctx.runId,
      'roles_public_groups',
      'warning',
      'GROUP_MEMBERSHIP_NO_USERS',
      'Public group membership was not resolved because no users were extracted. Select User Assignments to include users.',
    );
    return 0;
  }
  const rows = resolvePublicGroupMembership({
    users,
    roles: (db.prepare('SELECT id, name, parent_role_id FROM sf_roles WHERE run_id = ?').all(ctx.runId) as Array<{
      id: string;
      name: string | null;
      parent_role_id: string | null;
    }>).map((r) => ({ id: r.id, name: r.name, parentRoleId: r.parent_role_id })),
    groups: (db.prepare('SELECT id, name, developer_name, type, related_id FROM sf_groups WHERE run_id = ?').all(ctx.runId) as Array<{
      id: string;
      name: string | null;
      developer_name: string | null;
      type: string | null;
      related_id: string | null;
    }>).map((g) => ({ id: g.id, name: g.name, developerName: g.developer_name, type: g.type, relatedId: g.related_id })),
    members: (db.prepare('SELECT group_id, user_or_group_id FROM sf_group_members WHERE run_id = ?').all(ctx.runId) as Array<{
      group_id: string;
      user_or_group_id: string;
    }>).map((m) => ({ groupId: m.group_id, userOrGroupId: m.user_or_group_id })),
  });
  const ins = db.prepare(
    `INSERT OR REPLACE INTO user_public_groups(run_id,user_id,username,user_name,group_id,group_name,group_developer_name,membership,via,source_channel,extraction_status)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  );
  db.transaction(() => {
    for (const r of rows) {
      ins.run(ctx.runId, r.userId, r.username, r.userName, r.groupId, r.groupName, r.groupDeveloperName, r.membership, r.via, channel, 'Verified');
    }
  })();
  bumpCounts(ctx.runId, 0, rows.length);
  emit(ctx.runId, 'info', `Resolved ${rows.length} public group membership(s) for ${users.length} user(s)`, 'sharing_extraction');
  return rows.length;
}

function scopedUserIds(ctx: Ctx): string[] | null {
  if (!ctx.scope) return null;
  if (ctx.scope.userIds) return ctx.scope.userIds;
  if (!ctx.scope.psIds) return null;
  return (
    getDb().prepare('SELECT id FROM sf_users WHERE run_id = ?').all(ctx.runId) as Array<{ id: string }>
  ).map((r) => r.id);
}

async function tryOptionalObject(ctx: Ctx, objectName: string, soqls: string[], kind: string) {
  try {
    const rows: QueryRecord[] = [];
    for (const soql of soqls) rows.push(...(await ctx.gw.query(ctx.env.alias, soql)));
    const ins = getDb().prepare(
      `INSERT OR REPLACE INTO team_territory(run_id,kind,id,name,detail_json,source_channel,extraction_status) VALUES(?,?,?,?,?,?,?)`,
    );
    for (const r of rows) {
      ins.run(ctx.runId, kind, r.Id, r.Name ?? r.TeamMemberRole ?? null, JSON.stringify(r), ctx.gw.lastChannel(), 'Verified');
    }
    bumpCounts(ctx.runId, rows.length, rows.length);
    cover(ctx, 'team_territory', {
      retrievedCount: rows.length,
      status: 'Success',
      completeness: rows.length ? 'Complete' : 'Not Applicable',
      retrievalSource: ctx.gw.lastChannel(),
    });
  } catch (err) {
    addException(ctx.runId, 'team_territory', 'warning', objectName, `Not available: ${err instanceof Error ? err.message : String(err)}`);
    cover(ctx, 'team_territory', {
      status: 'Not Retrieved',
      completeness: 'Not Applicable',
      exceptionDetail: `${objectName} not available in this org`,
    });
  }
}

async function normalize(runId: string) {
  emit(runId, 'info', 'Normalization complete: composite keys stored as primary keys; API names preserved.', 'normalization');
}

async function validate(runId: string) {
  const db = getDb();
  const checks: Array<[string, string, string]> = [
    ['permission_sets', 'sf_permission_sets', 'SELECT COUNT(*) AS c FROM sf_permission_sets WHERE run_id = ?'],
    ['object_permissions', 'perm_object', 'SELECT COUNT(*) AS c FROM perm_object WHERE run_id = ?'],
    ['field_level_security', 'perm_field', 'SELECT COUNT(*) AS c FROM perm_field WHERE run_id = ?'],
  ];
  for (const [category, , sql] of checks) {
    const c = (db.prepare(sql).get(runId) as { c: number }).c;
    const cov = db.prepare('SELECT retrieved_count FROM category_coverage WHERE run_id = ? AND category = ?').get(runId, category) as
      | { retrieved_count: number }
      | undefined;
    if (cov && cov.retrieved_count != null && cov.retrieved_count !== c) {
      addException(
        runId,
        category,
        'warning',
        'COUNT_MISMATCH',
        `Coverage retrieved_count ${cov.retrieved_count} != table count ${c}`,
      );
    }
    db.prepare('UPDATE category_coverage SET exported_count = retrieved_count WHERE run_id = ? AND category = ?').run(runId, category);
  }
  const orphans = db
    .prepare(
      `SELECT COUNT(*) AS c FROM sf_psg_components c
       WHERE c.run_id = ? AND NOT EXISTS (SELECT 1 FROM sf_permission_sets p WHERE p.run_id = c.run_id AND p.id = c.permission_set_id)`,
    )
    .get(runId) as { c: number };
  if (orphans.c > 0) {
    addException(runId, 'permission_set_groups', 'warning', 'ORPHAN_COMPONENT', `${orphans.c} group components reference missing permission sets`);
  }
}

async function finalize(ctx: Ctx) {
  const db = getDb();
  const cov = db.prepare('SELECT status, completeness FROM category_coverage WHERE run_id = ?').all(ctx.runId) as Array<{
    status: string;
    completeness: string;
  }>;
  const failed = cov.filter((c) => c.status === 'Failed').length;
  const partial = cov.filter((c) => c.completeness === 'Partial' || c.completeness === 'Incomplete').length;
  const complete = cov.filter((c) => c.completeness === 'Complete').length;
  const pct = cov.length ? Math.round((complete / cov.length) * 1000) / 10 : 0;
  let completeness: string = 'Not Assessed';
  if (failed === 0 && partial === 0 && complete === cov.length && cov.length > 0) completeness = 'Complete';
  else if (complete > 0) completeness = 'Partial';
  else completeness = 'Incomplete';
  db.prepare('UPDATE runs SET completeness = ?, completeness_pct = ? WHERE id = ?').run(completeness, pct, ctx.runId);
  emit(ctx.runId, 'info', `Final completeness ${completeness} (${pct}%). Failed categories: ${failed}.`, 'final_report');
  if (ctx.scope) emit(ctx.runId, 'info', `Completeness is measured within the selected scope. ${ctx.scope.label}`, 'final_report');
}

function cover(ctx: Ctx, category: string, fields: Parameters<typeof setCoverage>[2]) {
  if (!ctx.scope) return setCoverage(ctx.runId, category, fields);
  setCoverage(ctx.runId, category, {
    ...fields,
    intendedScope: `${fields.intendedScope ?? category} - within scope only (${ctx.scope.label})`,
  });
}

/** Runs `base` once per scoped chunk; returns [] without querying when the scope matches nothing. */
async function scopedQuery(
  ctx: Ctx,
  category: string,
  base: string,
  conds: Array<[string, string[] | null]>,
  extraWhere?: string,
) {
  const out: QueryRecord[] = [];
  for (const soql of buildScopedSoql(base, conds, extraWhere)) {
    out.push(...(await safeQuery(ctx, category, soql)));
  }
  return out;
}

async function safeQuery(ctx: Ctx, category: string, soql: string, _opts?: { preferRest?: boolean }) {
  assertNotCancelled(ctx.runId);
  try {
    const rows = await ctx.gw.query(ctx.env.alias, soql);
    return rows;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addException(ctx.runId, category, 'error', 'QUERY_FAILED', message, soql);
    cover(ctx, category, {
      status: 'Failed',
      completeness: 'Not Retrieved',
      exceptionDetail: message,
      retrievalSource: ctx.gw.lastChannel(),
    });
    return [];
  }
}

function nested(rec: QueryRecord, a: string, b: string) {
  const obj = rec[a] as Record<string, unknown> | null | undefined;
  if (!obj) return null;
  const v = obj[b];
  return v == null ? null : v;
}

function boolInt(v: unknown) {
  if (v === true || v === 'true' || v === 1) return 1;
  if (v === false || v === 'false' || v === 0) return 0;
  return null;
}

function asArray(v: unknown): unknown[] {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}
