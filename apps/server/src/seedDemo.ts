import { DEFAULT_CATEGORY_IDS, STAGES, describeScope, type RunConfig } from '@spi/shared';
import { audit } from './auth.js';
import { getDb, newId } from './db/client.js';
import { addException, emit, setCoverage } from './jobs/events.js';
import { compareRuns } from './analysis/comparison.js';
import { generateReports } from './reports/generate.js';
import { summarize } from './validation/check.js';

const DEMO_KEY = 'demo_seeded';
const DEMO_VERSION = 'northstar-v1';

const T = (v: boolean) => (v ? 'TRUE' : 'FALSE');
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

type Env = { id: string; alias: string; label: 'Production' | 'Sandbox'; orgId: string; orgName: string };

function insert(table: string, cols: string[], rows: unknown[][]) {
  const sql = `INSERT INTO ${table}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`;
  const stmt = getDb().prepare(sql);
  const tx = getDb().transaction((batch: unknown[][]) => {
    for (const row of batch) stmt.run(...row);
  });
  tx(rows);
}

function cover(runId: string, category: string, count: number, source: string, extra?: { completeness?: string; exceptionDetail?: string; intendedScope?: string }) {
  setCoverage(runId, category, {
    intendedScope: extra?.intendedScope ?? 'All records in this run',
    retrievalSource: source,
    retrievedCount: count,
    exportedCount: count,
    status: extra?.exceptionDetail && extra.completeness === 'Incomplete' ? 'Failed' : 'Success',
    completeness: extra?.completeness ?? 'Complete',
    exceptionDetail: extra?.exceptionDetail,
  });
}

function finishStages(runId: string, started: string, finished: string) {
  for (const stage of STAGES) {
    getDb()
      .prepare(
        'INSERT OR REPLACE INTO run_stages(run_id, stage_id, status, started_at, finished_at, message) VALUES(?,?,?,?,?,?)',
      )
      .run(runId, stage.id, 'Completed', started, finished, null);
  }
}

function demoConfig(envId: string, extras: Partial<RunConfig> = {}): RunConfig {
  return {
    environmentIds: [envId],
    personaMode: 'both',
    categories: [...DEFAULT_CATEGORY_IDS],
    includeUnassignedPermissionSets: true,
    includeInactiveUsers: false,
    includeDataDictionary: true,
    runValidation: true,
    compareEnvironments: false,
    generateEffectiveAccess: true,
    outputFormat: 'both',
    zipCsv: true,
    sampleRecordAccessChecks: true,
    ...extras,
  };
}

function seedEnvironment(env: Env, username: string, created: string) {
  getDb()
    .prepare(
      `INSERT INTO environments(id,alias,label,verified_org_id,org_name,instance_url,instance_name,organization_type,api_version,is_sandbox,username,last_validated_at,last_extraction_at,status,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      env.id,
      env.alias,
      env.label,
      env.orgId,
      env.orgName,
      env.label === 'Production' ? 'https://northstar.my.salesforce.com' : 'https://northstar--uat.sandbox.my.salesforce.com',
      env.label === 'Production' ? 'NA99' : 'CS123',
      'Enterprise Edition',
      '62.0',
      env.label === 'Sandbox' ? 1 : 0,
      username,
      hoursAgo(2),
      created,
      'Connected',
      hoursAgo(400),
    );
}

type OrgVariant = 'prod' | 'uat';

/** Shared Salesforce-shaped IDs so Production and UAT can be compared by API name. */
const IDS = {
  users: {
    priya: '005000000000NS1AAA',
    marcus: '005000000000NS2AAA',
    elena: '005000000000NS3AAA',
  },
  profiles: {
    sales: '00e000000000NS1AAA',
    manager: '00e000000000NS2AAA',
    admin: '00e000000000NS3AAA',
    finance: '00e000000000NS4AAA',
  },
  ps: {
    salesBase: '0PS000000000NS1AAA',
    managerPlus: '0PS000000000NS2AAA',
    merchantRead: '0PS000000000NS4AAA',
    forecasting: '0PS000000000NS5AAA',
    profileSales: '0PS000000000NP1AAA',
    profileMgr: '0PS000000000NP2AAA',
    profileAdmin: '0PS000000000NP3AAA',
    profileFinance: '0PS000000000NP4AAA',
  },
  psg: { managers: '0PG000000000NS1AAA' },
  roles: { rep: '00E000000000NS1AAA', mgr: '00E000000000NS2AAA', ops: '00E000000000NS3AAA' },
  group: '00G000000000NS1AAA',
};

function seedRunInventory(runId: string, variant: OrgVariant) {
  const ch = 'REST';
  const { users, profiles, ps, psg, roles, group } = IDS;
  const includeElena = variant === 'prod';
  const includeForecast = variant === 'uat';
  const mgrViewAll = variant === 'uat';

  insert(
    'sf_profiles',
    ['run_id', 'id', 'name', 'user_license', 'description', 'permission_set_id', 'source_channel', 'extraction_status'],
    [
      [runId, profiles.sales, 'Custom Sales User', 'Salesforce', 'Field sales baseline', ps.profileSales, ch, 'Verified'],
      [runId, profiles.manager, 'Custom Sales Manager', 'Salesforce', 'Regional sales leadership', ps.profileMgr, ch, 'Verified'],
      [runId, profiles.admin, 'System Administrator', 'Salesforce', 'Org administration', ps.profileAdmin, ch, 'Verified'],
      ...(includeElena
        ? [[runId, profiles.finance, 'Custom Finance User', 'Salesforce', 'Merchant operations and billing', ps.profileFinance, ch, 'Verified']]
        : []),
    ],
  );

  insert(
    'sf_permission_sets',
    ['run_id', 'id', 'label', 'api_name', 'description', 'namespace', 'license', 'type', 'is_owned_by_profile', 'profile_id', 'is_custom', 'has_activation_required', 'assignment_count', 'source_channel', 'extraction_status'],
    [
      [runId, ps.salesBase, 'Sales Base', 'Sales_Base', 'Core CRM access for account executives', null, 'Salesforce', 'Regular', 0, null, 1, 0, 2, ch, 'Verified'],
      [runId, ps.managerPlus, 'Sales Manager Plus', 'Sales_Manager_Plus', 'Pipeline transfer, reporting, and team visibility', null, 'Salesforce', 'Regular', 0, null, 1, 0, 1, ch, 'Verified'],
      [runId, ps.merchantRead, 'Merchant Account Read', 'Merchant_Account_Read', 'Read-only access to merchant onboarding records', null, null, 'Regular', 0, null, 1, 0, includeElena ? 1 : 0, ch, 'Verified'],
      [runId, ps.profileSales, 'Custom Sales User', 'X00e000000000NS1AAA', 'Profile-owned', null, 'Salesforce', 'Regular', 1, profiles.sales, 0, 0, 1, ch, 'Verified'],
      [runId, ps.profileMgr, 'Custom Sales Manager', 'X00e000000000NS2AAA', 'Profile-owned', null, 'Salesforce', 'Regular', 1, profiles.manager, 0, 0, 1, ch, 'Verified'],
      [runId, ps.profileAdmin, 'System Administrator', 'X00e000000000NS3AAA', 'Profile-owned', null, 'Salesforce', 'Regular', 1, profiles.admin, 0, 0, 0, ch, 'Verified'],
      ...(includeElena
        ? [[runId, ps.profileFinance, 'Custom Finance User', 'X00e000000000NS4AAA', 'Profile-owned', null, 'Salesforce', 'Regular', 1, profiles.finance, 0, 0, 1, ch, 'Verified']]
        : []),
      ...(includeForecast
        ? [[runId, ps.forecasting, 'Pilot Forecasting', 'Pilot_Forecasting', 'UAT-only forecasting pilot; not in Production', null, null, 'Regular', 0, null, 1, 0, 1, ch, 'Verified']]
        : []),
    ],
  );

  insert(
    'sf_psg',
    ['run_id', 'id', 'developer_name', 'master_label', 'description', 'status', 'source_channel', 'extraction_status'],
    [[runId, psg.managers, 'Sales_Managers', 'Sales Managers', 'Bundles Sales Base with manager reporting', 'Updated', ch, 'Verified']],
  );
  insert(
    'sf_psg_components',
    ['run_id', 'id', 'permission_set_group_id', 'permission_set_id', 'permission_set_name', 'is_muting', 'source_channel', 'extraction_status'],
    [
      [runId, '0PL000000000NS1AAA', psg.managers, ps.salesBase, 'Sales_Base', 0, ch, 'Verified'],
      [runId, '0PL000000000NS2AAA', psg.managers, ps.managerPlus, 'Sales_Manager_Plus', 0, ch, 'Verified'],
    ],
  );

  const userRows = [
    [runId, users.priya, 'priya.patel@northstar.com', 'Priya Patel', profiles.sales, 'Custom Sales User', roles.rep, 'Account Executive', 'Sales', 'Account Executive', 1, 'Standard', '100000000000NS1AAA', ch, 'Verified'],
    [runId, users.marcus, 'marcus.webb@northstar.com', 'Marcus Webb', profiles.manager, 'Custom Sales Manager', roles.mgr, 'Regional Sales Manager', 'Sales', 'Regional Sales Manager', 1, 'Standard', '100000000000NS1AAA', ch, 'Verified'],
  ];
  if (includeElena) {
    userRows.push([
      runId, users.elena, 'elena.vasquez@northstar.com', 'Elena Vasquez', profiles.finance, 'Custom Finance User', roles.ops, 'Merchant Operations', 'Finance', 'Merchant Operations Analyst', 1, 'Standard', '100000000000NS1AAA', ch, 'Verified',
    ]);
  }
  insert(
    'sf_users',
    ['run_id', 'id', 'username', 'name', 'profile_id', 'profile_name', 'user_role_id', 'role_name', 'department', 'title', 'is_active', 'user_type', 'license_id', 'source_channel', 'extraction_status'],
    userRows,
  );

  const assignments = [
    [runId, '0Pa000000000NS1AAA', users.priya, 'priya.patel@northstar.com', ps.salesBase, 'Sales_Base', null, 0, ch, 'Verified'],
    [runId, '0Pa000000000NS2AAA', users.priya, 'priya.patel@northstar.com', ps.profileSales, 'X00e000000000NS1AAA', null, 1, ch, 'Verified'],
    [runId, '0Pa000000000NS3AAA', users.marcus, 'marcus.webb@northstar.com', ps.managerPlus, 'Sales_Manager_Plus', psg.managers, 0, ch, 'Verified'],
    [runId, '0Pa000000000NS4AAA', users.marcus, 'marcus.webb@northstar.com', ps.profileMgr, 'X00e000000000NS2AAA', null, 1, ch, 'Verified'],
  ];
  if (includeElena) {
    assignments.push([runId, '0Pa000000000NS5AAA', users.elena, 'elena.vasquez@northstar.com', ps.merchantRead, 'Merchant_Account_Read', null, 0, ch, 'Verified']);
    assignments.push([runId, '0Pa000000000NS6AAA', users.elena, 'elena.vasquez@northstar.com', ps.profileFinance, 'X00e000000000NS4AAA', null, 1, ch, 'Verified']);
  }
  if (includeForecast) {
    assignments.push([runId, '0Pa000000000NS7AAA', users.marcus, 'marcus.webb@northstar.com', ps.forecasting, 'Pilot_Forecasting', null, 0, ch, 'Verified']);
  }
  insert(
    'sf_ps_assignments',
    ['run_id', 'id', 'assignee_id', 'assignee_username', 'permission_set_id', 'permission_set_name', 'permission_set_group_id', 'is_profile', 'source_channel', 'extraction_status'],
    assignments,
  );

  const obj = (
    psId: string,
    psName: string,
    sobject: string,
    flags: [boolean, boolean, boolean, boolean, boolean, boolean],
  ) => [runId, psId, psName, sobject, T(flags[0]), T(flags[1]), T(flags[2]), T(flags[3]), T(flags[4]), T(flags[5]), ch, 'Verified'];

  insert(
    'perm_object',
    ['run_id', 'permission_set_id', 'permission_set_name', 'sobject_type', 'permissions_create', 'permissions_read', 'permissions_edit', 'permissions_delete', 'permissions_view_all', 'permissions_modify_all', 'source_channel', 'extraction_status'],
    [
      obj(ps.salesBase, 'Sales_Base', 'Account', [true, true, true, false, false, false]),
      obj(ps.salesBase, 'Sales_Base', 'Contact', [true, true, true, false, false, false]),
      obj(ps.salesBase, 'Sales_Base', 'Opportunity', [true, true, true, false, false, false]),
      obj(ps.salesBase, 'Sales_Base', 'Lead', [true, true, true, false, false, false]),
      obj(ps.managerPlus, 'Sales_Manager_Plus', 'Account', [true, true, true, true, mgrViewAll, false]),
      obj(ps.managerPlus, 'Sales_Manager_Plus', 'Opportunity', [true, true, true, true, true, false]),
      obj(ps.managerPlus, 'Sales_Manager_Plus', 'Case', [false, true, true, false, false, false]),
      obj(ps.merchantRead, 'Merchant_Account_Read', 'Merchant_Account__c', [false, true, false, false, false, false]),
      obj(ps.profileSales, 'X00e000000000NS1AAA', 'Account', [true, true, true, false, false, false]),
      ...(includeForecast ? [obj(ps.forecasting, 'Pilot_Forecasting', 'Opportunity', [false, true, false, false, false, false])] : []),
    ],
  );

  insert(
    'perm_field',
    ['run_id', 'permission_set_id', 'permission_set_name', 'sobject_type', 'field', 'permissions_read', 'permissions_edit', 'source_channel', 'extraction_status'],
    [
      [runId, ps.salesBase, 'Sales_Base', 'Account', 'Account.AnnualRevenue', T(true), T(false), 'BULK', 'Verified'],
      [runId, ps.salesBase, 'Sales_Base', 'Opportunity', 'Opportunity.Amount', T(true), T(true), 'BULK', 'Verified'],
      [runId, ps.managerPlus, 'Sales_Manager_Plus', 'Account', 'Account.AnnualRevenue', T(true), T(true), 'BULK', 'Verified'],
      [runId, ps.merchantRead, 'Merchant_Account_Read', 'Merchant_Account__c', 'Merchant_Account__c.MID__c', T(true), T(false), 'BULK', 'Verified'],
    ],
  );

  insert(
    'perm_record_type',
    ['run_id', 'source_kind', 'parent_name', 'sobject_type', 'record_type_label', 'developer_name', 'record_type_id', 'visible', 'is_default', 'source_channel', 'extraction_status'],
    [
      [runId, 'PermissionSet', 'Sales_Base', 'Account', 'Business', 'Business', '012000000000NS1AAA', T(true), T(false), 'METADATA', 'Verified'],
      [runId, 'Profile', 'Custom Sales User', 'Account', 'Business', 'Business', '012000000000NS1AAA', T(true), T(true), 'METADATA', 'Verified'],
      [runId, 'Profile', 'Custom Sales Manager', 'Account', 'Business', 'Business', '012000000000NS1AAA', T(true), T(true), 'METADATA', 'Verified'],
    ],
  );

  insert(
    'perm_system',
    ['run_id', 'permission_set_id', 'permission_set_name', 'permission_name', 'granted', 'source_channel', 'extraction_status'],
    [
      [runId, ps.salesBase, 'Sales_Base', 'ApiEnabled', T(true), ch, 'Verified'],
      [runId, ps.salesBase, 'Sales_Base', 'ViewSetup', T(false), ch, 'Verified'],
      [runId, ps.managerPlus, 'Sales_Manager_Plus', 'TransferAnyLead', T(true), ch, 'Verified'],
      [runId, ps.profileAdmin, 'X00e000000000NS3AAA', 'ModifyAllData', T(true), ch, 'Verified'],
      [runId, ps.profileAdmin, 'X00e000000000NS3AAA', 'ViewSetup', T(true), ch, 'Verified'],
    ],
  );

  insert(
    'perm_setup_entity',
    ['run_id', 'id', 'parent_id', 'parent_name', 'setup_entity_id', 'setup_entity_type', 'setup_entity_name', 'source_channel', 'extraction_status'],
    [
      [runId, '0Jf000000000NS1AAA', ps.salesBase, 'Sales_Base', '01p000000000NS1AAA', 'ApexClass', 'AccountService', 'BULK', 'Verified'],
      [runId, '0Jf000000000NS2AAA', ps.managerPlus, 'Sales_Manager_Plus', '01p000000000NS2AAA', 'ApexClass', 'OpportunityTransferService', 'BULK', 'Verified'],
      [runId, '0Jf000000000NS3AAA', ps.salesBase, 'Sales_Base', '02u000000000NS1AAA', 'TabSet', 'App: Sales Console', 'REST', 'Verified'],
    ],
  );

  insert(
    'perm_tab',
    ['run_id', 'parent_id', 'parent_name', 'tab_name', 'visibility', 'source_channel', 'extraction_status'],
    [
      [runId, ps.salesBase, 'Sales_Base', 'standard-Account', 'Visible', ch, 'Verified'],
      [runId, ps.salesBase, 'Sales_Base', 'standard-Opportunity', 'Visible', ch, 'Verified'],
      [runId, ps.managerPlus, 'Sales_Manager_Plus', 'standard-Dashboard', 'Visible', ch, 'Verified'],
    ],
  );

  insert(
    'sf_roles',
    ['run_id', 'id', 'name', 'developer_name', 'parent_role_id', 'rollup_description', 'source_channel', 'extraction_status'],
    [
      [runId, roles.mgr, 'Regional Sales Manager', 'Regional_Sales_Manager', null, 'Rolls up East and West field sales', ch, 'Verified'],
      [runId, roles.rep, 'Account Executive', 'Account_Executive', roles.mgr, 'Reports to Regional Sales Manager', ch, 'Verified'],
      [runId, roles.ops, 'Merchant Operations', 'Merchant_Operations', null, null, ch, 'Verified'],
    ],
  );
  insert(
    'sf_groups',
    ['run_id', 'id', 'name', 'developer_name', 'type', 'related_id', 'source_channel', 'extraction_status'],
    [[runId, group, 'Sales Public Group', 'Sales_Public_Group', 'Regular', null, ch, 'Verified']],
  );
  insert(
    'sf_group_members',
    ['run_id', 'id', 'group_id', 'user_or_group_id', 'source_channel', 'extraction_status'],
    [
      [runId, '00G000000000NM1AAA', group, users.priya, ch, 'Verified'],
      [runId, '00G000000000NM2AAA', group, users.marcus, ch, 'Verified'],
    ],
  );
  insert(
    'user_public_groups',
    ['run_id', 'user_id', 'username', 'user_name', 'group_id', 'group_name', 'group_developer_name', 'membership', 'via', 'source_channel', 'extraction_status'],
    [
      [runId, users.priya, 'priya.patel@northstar.com', 'Priya Patel', group, 'Sales Public Group', 'Sales_Public_Group', 'Direct', null, ch, 'Verified'],
      [runId, users.marcus, 'marcus.webb@northstar.com', 'Marcus Webb', group, 'Sales Public Group', 'Sales_Public_Group', 'Direct', null, ch, 'Verified'],
    ],
  );

  insert(
    'sharing_owd',
    ['run_id', 'qualified_api_name', 'label', 'internal_sharing_model', 'external_sharing_model', 'source_channel', 'extraction_status'],
    [
      [runId, 'Account', 'Account', 'ReadWrite', 'Private', 'TOOLING', 'Verified'],
      [runId, 'Opportunity', 'Opportunity', 'Private', 'Private', 'TOOLING', 'Verified'],
      [runId, 'Merchant_Account__c', 'Merchant Account', variant === 'prod' ? 'Private' : 'ReadWrite', 'Private', 'TOOLING', 'Verified'],
    ],
  );
  insert(
    'sharing_rules',
    ['run_id', 'object_api_name', 'rule_name', 'rule_type', 'access_level', 'shared_to', 'criteria', 'source_channel', 'extraction_status'],
    [[runId, 'Account', 'Share_Accounts_To_Sales', 'sharingOwnerRules', 'Read', '{"role":"Account_Executive"}', null, 'METADATA', 'Verified']],
  );
  insert(
    'restriction_rules',
    ['run_id', 'full_name', 'kind', 'target_entity', 'active', 'source_channel', 'extraction_status'],
    [[runId, 'Merchant_Account.OpsOnly', 'RestrictionRule', 'Merchant_Account__c', T(true), 'METADATA', 'Verified']],
  );
  insert(
    'team_territory',
    ['run_id', 'kind', 'id', 'name', 'detail_json', 'source_channel', 'extraction_status'],
    [[runId, 'AccountTeam', '0TM000000000NS1AAA', 'Account Manager', JSON.stringify({ TeamMemberRole: 'Account Manager', UserId: users.priya }), ch, 'Verified']],
  );
  insert(
    'sf_licenses',
    ['run_id', 'id', 'kind', 'name', 'total_licenses', 'used_licenses', 'source_channel', 'extraction_status'],
    [
      [runId, '100000000000NS1AAA', 'UserLicense', 'Salesforce', 250, includeElena ? 3 : 2, ch, 'Verified'],
      [runId, '0PL000000000PSL1', 'PermissionSetLicense', 'Sales Cloud User', 80, 2, ch, 'Verified'],
    ],
  );

  const n = (sql: string) => (getDb().prepare(sql).get(runId) as { c: number }).c;
  cover(runId, 'profiles', n('SELECT COUNT(*) AS c FROM sf_profiles WHERE run_id=?'), ch);
  cover(runId, 'permission_sets', n('SELECT COUNT(*) AS c FROM sf_permission_sets WHERE run_id=?'), ch);
  cover(runId, 'permission_set_groups', n('SELECT COUNT(*) AS c FROM sf_psg WHERE run_id=?'), ch);
  cover(runId, 'user_assignments', n('SELECT COUNT(*) AS c FROM sf_ps_assignments WHERE run_id=?'), ch);
  cover(runId, 'object_permissions', n('SELECT COUNT(*) AS c FROM perm_object WHERE run_id=?'), ch);
  cover(runId, 'field_level_security', n('SELECT COUNT(*) AS c FROM perm_field WHERE run_id=?'), 'BULK');
  cover(runId, 'record_type_permissions', n('SELECT COUNT(*) AS c FROM perm_record_type WHERE run_id=?'), 'METADATA');
  cover(runId, 'system_permissions', n('SELECT COUNT(*) AS c FROM perm_system WHERE run_id=?'), ch);
  cover(runId, 'apex_class_access', n('SELECT COUNT(*) AS c FROM perm_setup_entity WHERE run_id=?'), 'BULK', { completeness: 'Partial', exceptionDetail: 'Entity names resolved where the Id lookup succeeded.' });
  cover(runId, 'custom_permissions', 0, 'BULK', { completeness: 'Not Applicable', exceptionDetail: 'No custom permissions in this org.' });
  cover(runId, 'visualforce_page_access', 0, 'BULK', { completeness: 'Not Applicable' });
  cover(runId, 'application_tab_access', n('SELECT COUNT(*) AS c FROM perm_tab WHERE run_id=?'), ch);
  cover(runId, 'sharing_owd_rules', n('SELECT COUNT(*) AS c FROM sharing_owd WHERE run_id=?'), 'TOOLING+METADATA', { completeness: 'Partial', exceptionDetail: 'Sharing configuration documented; effective record access is not computed from rules alone.' });
  cover(runId, 'roles_public_groups', n('SELECT COUNT(*) AS c FROM sf_roles WHERE run_id=?'), ch);
  cover(runId, 'team_territory', 1, ch);
  cover(runId, 'restriction_rules', 1, 'METADATA');
  cover(runId, 'licenses', 2, ch);

  const retrieved = getDb().prepare('SELECT SUM(retrieved_count) AS c FROM category_coverage WHERE run_id=?').get(runId) as { c: number };
  getDb().prepare('UPDATE runs SET retrieved_records=?, processed_records=? WHERE id=?').run(retrieved.c ?? 0, retrieved.c ?? 0, runId);
}

function seedPersonas(prodRunId: string, prodEnvId: string) {
  const { users, profiles, ps } = IDS;
  const sales = newId('per_');
  const manager = newId('per_');
  const now = hoursAgo(20);
  insert(
    'personas',
    ['id', 'name', 'description', 'business_role', 'mapping_criteria', 'mapping_status', 'mapping_source', 'last_validated_at', 'created_at', 'updated_at'],
    [
      [sales, 'Field Sales Representative', 'Owns a book of merchant prospects and works Accounts, Contacts, Leads, and Opportunities. Does not see other reps\' pipelines.', 'Account Executive', 'profile=Custom Sales User; department=Sales; title=Account Executive', 'Approved', 'Inferred from extraction metadata', now, hoursAgo(30), now],
      [manager, 'Sales Manager', 'Regional leader. Needs transfer, team reporting, and Case visibility. Mapping is still Proposed pending security review.', 'Regional Sales Manager', 'profile=Custom Sales Manager; department=Sales', 'Proposed', 'Inferred from extraction metadata', null, hoursAgo(30), hoursAgo(30)],
    ],
  );
  insert(
    'persona_mappings',
    ['id', 'persona_id', 'subject_type', 'subject_id', 'subject_name', 'criteria', 'status', 'evidence_json', 'source', 'environment_id', 'run_id', 'created_at'],
    [
      [newId('map_'), sales, 'profile', profiles.sales, 'Custom Sales User', 'profile=Custom Sales User', 'Approved', JSON.stringify({ users: 1, sample: 'priya.patel@northstar.com' }), 'inferred', prodEnvId, prodRunId, hoursAgo(30)],
      [newId('map_'), sales, 'permission_set', ps.salesBase, 'Sales_Base', null, 'Approved', JSON.stringify({ assignedTo: ['priya.patel@northstar.com'] }), 'inferred', prodEnvId, prodRunId, hoursAgo(30)],
      [newId('map_'), sales, 'user', users.priya, 'Priya Patel', null, 'Approved', JSON.stringify({ title: 'Account Executive' }), 'manual', prodEnvId, prodRunId, hoursAgo(22)],
      [newId('map_'), manager, 'profile', profiles.manager, 'Custom Sales Manager', 'profile=Custom Sales Manager', 'Proposed', JSON.stringify({ users: 1, sample: 'marcus.webb@northstar.com' }), 'inferred', prodEnvId, prodRunId, hoursAgo(30)],
      [newId('map_'), manager, 'permission_set', ps.managerPlus, 'Sales_Manager_Plus', null, 'Proposed', JSON.stringify({ via: 'Sales_Managers group' }), 'inferred', prodEnvId, prodRunId, hoursAgo(30)],
    ],
  );
  insert(
    'persona_history',
    ['persona_id', 'action', 'actor', 'detail', 'ts'],
    [
      [sales, 'inferred', 'system', `Created from run ${prodRunId} with 1 user`, hoursAgo(30)],
      [sales, 'approve', 'local-operator', 'Approved after walking through Priya Patel with Sales Ops', hoursAgo(22)],
      [manager, 'inferred', 'system', `Created from run ${prodRunId} with 1 user`, hoursAgo(30)],
    ],
  );
  insert(
    'effective_access',
    ['run_id', 'persona_id', 'persona_name', 'representative_user_id', 'representative_username', 'resource', 'field_or_record_type', 'dimension', 'assessed_result', 'granting_source', 'constraints', 'evidence_source', 'assessment_method', 'verification_status', 'limitations', 'variance_note'],
    [
      [prodRunId, sales, 'Field Sales Representative', users.priya, 'priya.patel@northstar.com', 'Account', null, 'object', 'Read, Create, Edit', 'Sales_Base; Custom Sales User', 'OWD ReadWrite; no View All', 'ObjectPermissions', 'Union of grants', 'Partially Assessed', 'View All is not granted; sharing rules may still expose accounts owned by the role.', null],
      [prodRunId, sales, 'Field Sales Representative', users.priya, 'priya.patel@northstar.com', 'Account', 'AnnualRevenue', 'field', 'Read', 'Sales_Base', null, 'FieldPermissions', 'Union of grants', 'Verified', 'Edit is not granted on AnnualRevenue.', null],
      [prodRunId, sales, 'Field Sales Representative', users.priya, 'priya.patel@northstar.com', 'Opportunity', null, 'object', 'Read, Create, Edit', 'Sales_Base', 'OWD Private', 'ObjectPermissions', 'Union of grants', 'Partially Assessed', 'Private OWD: the user sees owned opportunities plus those shared by role or team.', null],
      [prodRunId, manager, 'Sales Manager', users.marcus, 'marcus.webb@northstar.com', 'Account', null, 'object', 'Read, Create, Edit, Delete', 'Sales_Manager_Plus', 'OWD ReadWrite', 'ObjectPermissions', 'Union of grants', 'Partially Assessed', 'View All is not granted in Production (it is granted in UAT).', 'Sandbox has View All on Account for this permission set.'],
    ],
  );
  return { sales, manager };
}

function seedValidation(prodRunId: string) {
  const id = newId('val_');
  const sheets = [{ name: 'Object access', headers: ['Persona', 'Object', 'Create', 'Read', 'Edit', 'Delete', 'View All'], rowCount: 4, sample: [], detected: null }];
  const mapping = [{ sheetName: 'Object access', include: true, accessType: 'object', subjectType: 'persona', mapping: { subject: 'Persona', object: 'Object' } }];
  getDb()
    .prepare('INSERT INTO validations(id, run_id, name, source_filename, status, sheets_json, mapping_json, created_at, checked_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(id, prodRunId, 'Q3 sales access matrix', 'Northstar_Sales_Access_Matrix.xlsx', 'Completed', JSON.stringify(sheets), JSON.stringify(mapping), hoursAgo(18), hoursAgo(18));
  insert(
    'validation_rows',
    ['validation_id', 'seq', 'source_sheet', 'source_row', 'subject_type', 'subject', 'access_type', 'item', 'expected', 'actual', 'result', 'explanation', 'actual_json'],
    [
      [id, 1, 'Object access', 2, 'persona', 'Field Sales Representative', 'object', 'Account', 'Create, Read, Edit', 'Create, Read, Edit', 'Match', 'The org agrees with the sheet.', null],
      [id, 2, 'Object access', 3, 'persona', 'Field Sales Representative', 'object', 'Opportunity', 'Create, Read, Edit', 'Create, Read, Edit', 'Match', 'The org agrees with the sheet.', null],
      [id, 3, 'Object access', 4, 'persona', 'Sales Manager', 'object', 'Account', 'Create, Read, Edit, Delete, View All', 'Create, Read, Edit, Delete', 'Mismatch', 'The sheet expects View All. Production grants CRUD only; View All is present in UAT.', null],
      [id, 4, 'Object access', 5, 'persona', 'Sales Manager', 'object', 'Case', 'Read, Edit', 'Read, Edit', 'Match', 'The org agrees with the sheet.', null],
      [id, 5, 'Object access', null, 'persona', 'Field Sales Representative', 'object', 'Lead', '', 'Create, Read, Edit', 'Extra in org', 'The org grants Lead access that the sheet does not list for this persona.', null],
    ],
  );
  getDb().prepare('UPDATE validations SET summary_json=? WHERE id=?').run(JSON.stringify(summarize(id)), id);
  return id;
}

function seedMatrix(uatEnvId: string, uatRunId: string, validationId: string) {
  const linkId = newId('mxl_');
  const sheets = [
    {
      layout: 'long',
      sheetName: 'Object access',
      include: true,
      accessType: 'object',
      subjectType: 'persona',
      mapping: { subject: 'Persona', object: 'Object' },
    },
  ];
  const cfg = demoConfig(uatEnvId, {
    name: 'Sales Console security matrix',
    scope: {
      orgId: '00D000000000NS2AAA',
      userIds: [IDS.users.marcus],
      users: [{ id: IDS.users.marcus, name: 'Marcus Webb', username: 'marcus.webb@northstar.com' }],
      permissionSetIds: [IDS.ps.managerPlus, IDS.ps.profileMgr, IDS.ps.salesBase],
      permissionSetNames: ['Sales_Manager_Plus', 'Sales_Base'],
      profileNames: ['Custom Sales Manager'],
      app: {
        definitionId: '06m000000000NS1AAA',
        applicationId: '02u000000000NS1AAA',
        developerName: 'Sales_Console',
        label: 'Sales Console',
        objectApiNames: ['Account', 'Contact', 'Opportunity', 'Lead', 'Case'],
        tabNames: ['standard-Account', 'standard-Opportunity', 'standard-Lead'],
      },
    },
  });
  getDb()
    .prepare(
      `INSERT INTO matrix_links(id,name,source_kind,source_ref,source_title,environment_id,run_config_json,sheets_json,jira_jql,trigger_status,allowed_movers_json,comment_on_ticket,enabled,created_at,updated_at,last_synced_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      linkId,
      'Sales Security Matrix',
      'upload_xlsx',
      'demo-upload-sales-matrix',
      'Northstar_Sales_Access_Matrix.xlsx',
      uatEnvId,
      JSON.stringify({ scopeFromRunId: uatRunId, config: cfg }),
      JSON.stringify(sheets),
      'project = SFCORE AND component = Security',
      'Ready for QA',
      JSON.stringify(['priya.architect@northstar.com']),
      1,
      1,
      hoursAgo(40),
      hoursAgo(6),
      hoursAgo(6),
    );

  const done = newId('mxs_');
  getDb()
    .prepare(
      `INSERT INTO matrix_syncs(id,link_id,trigger,ticket_key,ticket_summary,moved_by,transitioned_at,reuse_run_id,run_id,validation_id,status,stage,output_json,error,created_at,finished_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      done,
      linkId,
      'jira',
      'SFCORE-1842',
      'Expose Merchant Account read access to Sales Manager in UAT',
      'Priya Architect',
      hoursAgo(6),
      uatRunId,
      uatRunId,
      validationId,
      'Completed',
      null,
      JSON.stringify({
        tabs: ['SFCORE-1842 Object access', 'SFCORE-1842 change log'],
        url: null,
        filename: null,
        changed: 1,
        added: 1,
        unchecked: 0,
        comment: 'Posted',
      }),
      null,
      hoursAgo(6),
      hoursAgo(5.5),
    );

  const failed = newId('mxs_');
  getDb()
    .prepare(
      `INSERT INTO matrix_syncs(id,link_id,trigger,ticket_key,ticket_summary,moved_by,transitioned_at,reuse_run_id,run_id,validation_id,status,stage,output_json,error,created_at,finished_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      failed,
      linkId,
      'manual',
      'SFCORE-1901',
      'Align Case object access with the Q4 matrix',
      'local-operator',
      hoursAgo(1),
      null,
      null,
      null,
      'Failed',
      null,
      null,
      'The sheet no longer matches the saved mapping: Tab "Object access" is no longer in the sheet.',
      hoursAgo(1),
      hoursAgo(1),
    );
  return linkId;
}

function seedSchedules(prodEnvId: string, uatEnvId: string) {
  const weekly = newId('sch_');
  const nightly = newId('sch_');
  const weeklyCfg = demoConfig(prodEnvId, { name: 'Weekly production audit' });
  const nightlyCfg = demoConfig(uatEnvId, { name: 'Nightly UAT snapshot' });
  getDb()
    .prepare('INSERT INTO schedules(id,name,cron,timezone,enabled,config_json,last_run_at,next_run_at,last_status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(weekly, 'Weekly production audit', '0 7 * * 1', 'America/New_York', 1, JSON.stringify(weeklyCfg), hoursAgo(24 * 7), hoursAgo(-24 * 3), 'Completed', hoursAgo(200));
  getDb()
    .prepare('INSERT INTO schedules(id,name,cron,timezone,enabled,config_json,last_run_at,next_run_at,last_status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(nightly, 'Nightly UAT snapshot', '30 2 * * *', 'America/New_York', 0, JSON.stringify(nightlyCfg), hoursAgo(20), null, 'Disabled', hoursAgo(80));
}

/** Inserts a small, realistic Northstar Payments story so every dashboard tab has something to show. Idempotent. */
export async function seedDemo(opts: { force?: boolean } = {}) {
  const db = getDb();
  const existing = db.prepare('SELECT value FROM settings WHERE key=?').get(DEMO_KEY) as { value: string } | undefined;
  if (existing?.value === DEMO_VERSION && !opts.force) {
    return { skipped: true, reason: `Demo data already present (${DEMO_VERSION}). Pass --force to replace it.` };
  }
  if (existing && opts.force) {
    throw new Error('Re-seeding in place is not supported while a live database already has demo rows. Use a fresh data directory, or delete settings key demo_seeded after removing demo environments.');
  }

  const prod: Env = { id: newId('env_'), alias: 'demo-northstar-prod', label: 'Production', orgId: '00D000000000NS1AAA', orgName: 'Northstar Payments' };
  const uat: Env = { id: newId('env_'), alias: 'demo-northstar-uat', label: 'Sandbox', orgId: '00D000000000NS2AAA', orgName: 'Northstar Payments UAT' };
  const prodRunId = newId('run_');
  const uatRunId = newId('run_');
  const prodStarted = hoursAgo(28);
  const prodFinished = hoursAgo(26);
  const uatStarted = hoursAgo(8);
  const uatFinished = hoursAgo(7);

  seedEnvironment(prod, 'integration.user@northstar.com', prodFinished);
  seedEnvironment(uat, 'integration.user@northstar.com.uat', uatFinished);

  const prodCfg = demoConfig(prod.id, { name: 'Weekly production audit' });
  const uatScope = {
    orgId: uat.orgId,
    userIds: [IDS.users.marcus],
    users: [{ id: IDS.users.marcus, name: 'Marcus Webb', username: 'marcus.webb@northstar.com' }],
    permissionSetIds: [IDS.ps.managerPlus, IDS.ps.profileMgr, IDS.ps.salesBase],
    permissionSetNames: ['Sales_Manager_Plus', 'Sales_Base'],
    profileNames: ['Custom Sales Manager'],
    app: {
      definitionId: '06m000000000NS1AAA',
      applicationId: '02u000000000NS1AAA',
      developerName: 'Sales_Console',
      label: 'Sales Console',
      objectApiNames: ['Account', 'Contact', 'Opportunity', 'Lead', 'Case'],
      tabNames: ['standard-Account', 'standard-Opportunity', 'standard-Lead', 'standard-home'],
    },
  };
  const uatCfg = demoConfig(uat.id, { name: 'Sales Console — Marcus Webb', scope: uatScope });

  db.prepare(
    `INSERT INTO runs(id,environment_id,org_id,org_name,environment_label,status,stage,config_json,initiator,started_at,finished_at,duration_ms,warning_count,error_count,completeness,completeness_pct,created_at,name)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(prodRunId, prod.id, prod.orgId, prod.orgName, 'Production', 'Completed', 'final_report', JSON.stringify(prodCfg), 'local-operator', prodStarted, prodFinished, 18 * 60_000, 0, 0, 'Complete', 93.3, hoursAgo(29), 'Weekly production audit');
  db.prepare(
    `INSERT INTO runs(id,environment_id,org_id,org_name,environment_label,status,stage,config_json,initiator,started_at,finished_at,duration_ms,warning_count,error_count,completeness,completeness_pct,created_at,name)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(uatRunId, uat.id, uat.orgId, uat.orgName, 'Sandbox', 'Completed with exceptions', 'final_report', JSON.stringify(uatCfg), 'local-operator', uatStarted, uatFinished, 9 * 60_000, 1, 0, 'Partial', 86.7, hoursAgo(9), 'Sales Console — Marcus Webb');

  finishStages(prodRunId, prodStarted, prodFinished);
  finishStages(uatRunId, uatStarted, uatFinished);
  seedRunInventory(prodRunId, 'prod');
  seedRunInventory(uatRunId, 'uat');

  db.prepare('INSERT INTO run_scope(run_id,label,resolved_json) VALUES(?,?,?)').run(
    prodRunId,
    'Full org inventory',
    JSON.stringify({ label: 'Full org inventory', sameOrg: true, psIds: null, permissionSets: [], profileIds: null, psgIds: null, userIds: null, users: [], objects: null, tabNames: null, app: null, unmappedTabs: [], notes: [] }),
  );
  db.prepare('INSERT INTO run_scope(run_id,label,resolved_json) VALUES(?,?,?)').run(
    uatRunId,
    describeScope(uatCfg.scope),
    JSON.stringify({
      label: describeScope(uatCfg.scope),
      sameOrg: true,
      psIds: uatScope.permissionSetIds,
      permissionSets: [
        { id: IDS.ps.managerPlus, name: 'Sales_Manager_Plus', type: 'Regular' },
        { id: IDS.ps.salesBase, name: 'Sales_Base', type: 'Regular' },
      ],
      profileIds: [IDS.profiles.manager],
      psgIds: [IDS.psg.managers],
      userIds: [IDS.users.marcus],
      users: uatScope.users,
      objects: uatScope.app.objectApiNames,
      tabNames: uatScope.app.tabNames,
      app: { definitionId: uatScope.app.definitionId, applicationId: uatScope.app.applicationId, developerName: uatScope.app.developerName, label: uatScope.app.label },
      unmappedTabs: ['Home'],
      notes: [],
    }),
  );

  emit(prodRunId, 'info', `Verified org ${prod.orgName} (${prod.orgId}) as Production`, 'connection_validation');
  emit(prodRunId, 'info', 'Full org inventory', 'connection_validation');
  emit(prodRunId, 'info', 'Final completeness Complete (93.3%). Failed categories: 0.', 'final_report');
  emit(uatRunId, 'info', `Verified org ${uat.orgName} (${uat.orgId}) as Sandbox`, 'connection_validation');
  emit(uatRunId, 'info', describeScope(uatCfg.scope), 'connection_validation');
  addException(uatRunId, 'application_tab_access', 'warning', 'APP_TAB_NOT_APPLICABLE', 'Tab "Home" is not tied to an object; object and field permissions are Not Applicable for it.');

  const personas = seedPersonas(prodRunId, prod.id);
  const comparisonId = compareRuns(prodRunId, uatRunId, { name: 'Weekly prod vs UAT', leftLabel: 'Production', rightLabel: 'UAT' });
  const validationId = seedValidation(prodRunId);
  seedMatrix(uat.id, uatRunId, validationId);
  seedSchedules(prod.id, uat.id);

  getDb()
    .prepare('INSERT INTO run_configs(id,name,config_json,created_at,updated_at) VALUES(?,?,?,?,?)')
    .run(newId('cfg_'), 'Weekly production audit', JSON.stringify(prodCfg), hoursAgo(200), hoursAgo(28));

  audit('environment.test', prod.id, prod.orgId);
  audit('run.create', prodRunId, prod.id);
  audit('persona.approve', personas.sales);
  audit('run.create', uatRunId, uat.id);
  audit('comparison.create', comparisonId);
  audit('matrix.sync', undefined, 'SFCORE-1842: 1 changed, 1 added, 0 not checked');

  try {
    await generateReports(prodRunId, 'xlsx');
    await generateReports(prodRunId, 'csv');
    await generateReports(uatRunId, 'xlsx');
    await generateReports(uatRunId, 'csv');
  } catch (err) {
    addException(prodRunId, 'excel_generation', 'warning', 'DEMO_REPORTS', `Workbook generation skipped: ${err instanceof Error ? err.message : String(err)}`);
  }

  db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(DEMO_KEY, DEMO_VERSION);
  return {
    skipped: false,
    production: { envId: prod.id, runId: prodRunId, alias: prod.alias },
    sandbox: { envId: uat.id, runId: uatRunId, alias: uat.alias },
    comparisonId,
    personas,
  };
}
