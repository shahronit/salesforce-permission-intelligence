import { columnLabel } from '@spi/shared';
import { countRows } from './rows.js';

export type SheetSpec = {
  /** Stable identifier used by the export API; derived from the sheet name. */
  key: string;
  name: string;
  category: string;
  description: string;
  table: string;
  columns: string[];
  /** SQL condition; every `?` is bound to the run id. */
  where: string;
  /** Monotonic column used for keyset paging. Views expose the base table rowid as `row_key`. */
  rowKey?: string;
};

const RUN_WHERE = 'run_id = ?';

type SpecInput = Omit<SheetSpec, 'key'>;

const SPECS: SpecInput[] = [
  {
    name: 'Persona Definitions',
    category: 'personas',
    description: 'Personas defined in the app and how they map to Salesforce users.',
    table: 'personas',
    columns: ['id', 'name', 'description', 'business_role', 'mapping_criteria', 'mapping_status', 'mapping_source', 'last_validated_at'],
    where: '1 = 1',
  },
  {
    name: 'Persona-to-User Mapping',
    category: 'persona_mappings',
    description: 'Users, profiles, or permission sets mapped to each persona for this run.',
    table: 'persona_mappings',
    columns: ['id', 'persona_id', 'subject_type', 'subject_id', 'subject_name', 'status', 'source', 'run_id'],
    where: 'run_id = ? OR run_id IS NULL',
  },
  {
    name: 'Permission Set Inventory',
    category: 'permission_sets',
    description: 'Every permission set and profile-owned permission set with license and assignment count.',
    table: 'sf_permission_sets',
    columns: ['id', 'label', 'api_name', 'description', 'namespace', 'license', 'type', 'is_owned_by_profile', 'assignment_count', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
  },
  {
    name: 'Permission Set Assignments',
    category: 'user_assignments',
    description: 'Which users hold which permission sets, groups, and profiles.',
    table: 'sf_ps_assignments',
    columns: ['id', 'assignee_id', 'assignee_username', 'permission_set_id', 'permission_set_name', 'permission_set_group_id', 'is_profile', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
  },
  {
    name: 'Permission Set Group Components',
    category: 'permission_set_groups',
    description: 'Permission sets (including muting sets) contained in each permission set group.',
    table: 'sf_psg_components',
    columns: ['id', 'permission_set_group_id', 'permission_set_id', 'permission_set_name', 'is_muting', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
  },
  {
    name: 'Profiles',
    category: 'profiles',
    description: 'Profiles retrieved in this run with their user license.',
    table: 'sf_profiles',
    columns: ['name', 'user_license', 'description', 'id', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
  },
  {
    name: 'Profile Object Permissions',
    category: 'profiles',
    description: 'Object access granted at the profile level (the profile-owned permission set), by profile name.',
    table: 'v_profile_object_permissions',
    columns: ['profile_name', 'user_license', 'sobject_type', 'permissions_create', 'permissions_read', 'permissions_edit', 'permissions_delete', 'permissions_view_all', 'permissions_modify_all', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
    rowKey: 'row_key',
  },
  {
    name: 'Profile Field-Level Security',
    category: 'profiles',
    description: 'Field read and edit access granted at the profile level, by profile name.',
    table: 'v_profile_field_permissions',
    columns: ['profile_name', 'user_license', 'sobject_type', 'field', 'permissions_read', 'permissions_edit', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
    rowKey: 'row_key',
  },
  {
    name: 'Profile System Permissions',
    category: 'profiles',
    description: 'System and user permissions on each profile.',
    table: 'v_profile_system_permissions',
    columns: ['profile_name', 'user_license', 'permission_name', 'granted', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
    rowKey: 'row_key',
  },
  {
    name: 'Profile Tab Settings',
    category: 'profiles',
    description: 'Tab visibility set on each profile.',
    table: 'v_profile_tab_settings',
    columns: ['profile_name', 'user_license', 'tab_name', 'visibility', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
    rowKey: 'row_key',
  },
  {
    name: 'Profile Apex and VF Access',
    category: 'profiles',
    description: 'Apex classes, Visualforce pages, custom permissions, and apps enabled on each profile.',
    table: 'v_profile_setup_access',
    columns: ['profile_name', 'user_license', 'setup_entity_type', 'setup_entity_name', 'setup_entity_id', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
    rowKey: 'row_key',
  },
  {
    name: 'Profile Record Types',
    category: 'profiles',
    description: 'Record type visibility and defaults on each profile, from the Metadata API.',
    table: 'perm_record_type',
    columns: ['parent_name', 'sobject_type', 'record_type_label', 'developer_name', 'record_type_id', 'visible', 'is_default', 'source_channel', 'extraction_status'],
    where: "run_id = ? AND source_kind = 'Profile'",
  },
  {
    name: 'Object Permissions',
    category: 'object_permissions',
    description: 'Create, Read, Edit, Delete, View All, and Modify All per permission set and object.',
    table: 'perm_object',
    columns: ['permission_set_id', 'permission_set_name', 'sobject_type', 'permissions_create', 'permissions_read', 'permissions_edit', 'permissions_delete', 'permissions_view_all', 'permissions_modify_all', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
  },
  {
    name: 'Field-Level Security',
    category: 'field_level_security',
    description: 'Field read and edit access per permission set.',
    table: 'perm_field',
    columns: ['permission_set_id', 'permission_set_name', 'sobject_type', 'field', 'permissions_read', 'permissions_edit', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
  },
  {
    name: 'Record Type Permissions',
    category: 'record_type_permissions',
    description: 'Record type visibility and defaults per profile or permission set.',
    table: 'perm_record_type',
    columns: ['source_kind', 'parent_name', 'sobject_type', 'record_type_label', 'developer_name', 'record_type_id', 'visible', 'is_default', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
  },
  {
    name: 'System Permissions',
    category: 'system_permissions',
    description: 'System and user permissions granted by each permission set.',
    table: 'perm_system',
    columns: ['permission_set_id', 'permission_set_name', 'permission_name', 'granted', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
  },
  {
    name: 'Apex and Visualforce Access',
    category: 'apex_class_access',
    description: 'Apex classes, Visualforce pages, and other setup entities enabled per permission set.',
    table: 'perm_setup_entity',
    columns: ['parent_id', 'parent_name', 'setup_entity_type', 'setup_entity_id', 'setup_entity_name', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
  },
  {
    name: 'Sharing Rules and Configuration',
    category: 'sharing_owd_rules',
    description: 'Organization-wide defaults (internal and external) per object.',
    table: 'sharing_owd',
    columns: ['qualified_api_name', 'label', 'internal_sharing_model', 'external_sharing_model', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
  },
  {
    name: 'Roles Groups Teams Territories',
    category: 'roles_public_groups',
    description: 'Role hierarchy entries.',
    table: 'sf_roles',
    columns: ['id', 'name', 'developer_name', 'parent_role_id', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
  },
  {
    name: 'Public Groups',
    category: 'roles_public_groups',
    description: 'Public groups (Group.Type = Regular) retrieved in this run. Scoped runs list only the groups the selected users belong to.',
    table: 'sf_groups',
    columns: ['name', 'developer_name', 'id', 'source_channel', 'extraction_status'],
    where: "run_id = ? AND type = 'Regular'",
  },
  {
    name: 'Public Group Membership',
    category: 'roles_public_groups',
    description: 'Public groups each user belongs to, directly or through nested groups, roles, and All Internal Users.',
    table: 'user_public_groups',
    columns: ['user_name', 'username', 'user_id', 'group_name', 'group_developer_name', 'group_id', 'membership', 'via', 'source_channel', 'extraction_status'],
    where: RUN_WHERE,
  },
  {
    name: 'Persona-Level Access Assessment',
    category: 'effective_access',
    description: 'Assessed effective access per persona, with granting source and limitations.',
    table: 'effective_access',
    columns: ['persona_name', 'representative_username', 'resource', 'dimension', 'assessed_result', 'granting_source', 'verification_status', 'limitations', 'variance_note'],
    where: RUN_WHERE,
  },
  {
    name: 'Data Quality and Exceptions',
    category: 'quality',
    description: 'Warnings and errors raised during extraction.',
    table: 'exceptions',
    columns: ['category', 'severity', 'code', 'message', 'detail', 'ts'],
    where: RUN_WHERE,
  },
  {
    name: 'Coverage Matrix',
    category: 'coverage',
    description: 'Per-category retrieval source, record counts, and completeness.',
    table: 'category_coverage',
    columns: ['category', 'intended_scope', 'retrieval_source', 'retrieved_count', 'exported_count', 'status', 'completeness', 'exception_detail'],
    where: RUN_WHERE,
  },
];

export function slug(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

export function sheetSpecs(): SheetSpec[] {
  return SPECS.map((s) => ({ ...s, key: slug(s.name) }));
}

export function specParams(spec: SheetSpec, runId: string): unknown[] {
  return Array.from({ length: (spec.where.match(/\?/g) ?? []).length }, () => runId);
}

export function specRowCount(spec: SheetSpec, runId: string) {
  return countRows(spec.table, spec.where, specParams(spec, runId));
}

export type ExportableSheet = {
  key: string;
  name: string;
  category: string;
  description: string;
  rowCount: number;
  columns: Array<{ name: string; label: string }>;
};

/** Every sheet with its row count for the run, so the UI can offer column selection and grey out empty sheets. */
export function exportableSheets(runId: string): ExportableSheet[] {
  return sheetSpecs().map((s) => ({
    key: s.key,
    name: s.name,
    category: s.category,
    description: s.description,
    rowCount: specRowCount(s, runId),
    columns: s.columns.map((c) => ({ name: c, label: columnLabel(c) })),
  }));
}

export type SheetSelection = { key: string; columns: string[] };

/**
 * Applies a user selection to the sheet specs. Column names are whitelisted against each spec, so request
 * values never reach SQL; unknown sheets or columns are rejected. Selected columns keep the spec order.
 */
export function selectSpecs(selection: SheetSelection[]): SheetSpec[] {
  const byKey = new Map(sheetSpecs().map((s) => [s.key, s]));
  const out: SheetSpec[] = [];
  const seen = new Set<string>();
  for (const sel of selection) {
    const spec = byKey.get(sel.key);
    if (!spec) throw Object.assign(new Error(`Unknown sheet: ${sel.key}`), { statusCode: 400 });
    if (seen.has(sel.key)) continue;
    seen.add(sel.key);
    const wanted = new Set(sel.columns);
    const unknown = sel.columns.filter((c) => !spec.columns.includes(c));
    if (unknown.length) throw Object.assign(new Error(`Unknown column(s) for ${spec.name}: ${unknown.join(', ')}`), { statusCode: 400 });
    const columns = spec.columns.filter((c) => wanted.has(c));
    if (!columns.length) throw Object.assign(new Error(`Select at least one column for ${spec.name}`), { statusCode: 400 });
    out.push({ ...spec, columns });
  }
  return out;
}
