export type ColumnDef = {
  name: string;
  type: 'text' | 'boolean' | 'integer' | 'datetime' | 'status';
  description: string;
  sheet: string;
};

export const DATA_DICTIONARY: ColumnDef[] = [
  { sheet: 'All', name: 'environment', type: 'text', description: 'Verified environment classification: Production or Sandbox.' },
  { sheet: 'All', name: 'org_id', type: 'text', description: 'Salesforce Organization.Id confirmed at extraction time.' },
  { sheet: 'All', name: 'extraction_run_id', type: 'text', description: 'Local run identifier.' },
  { sheet: 'All', name: 'extraction_timestamp', type: 'datetime', description: 'ISO-8601 start time of the extraction.' },
  { sheet: 'All', name: 'source_channel', type: 'text', description: 'Retrieval channel: MCP, REST, BULK, TOOLING, METADATA, DERIVED, or FIXTURE.' },
  { sheet: 'All', name: 'source_ref', type: 'text', description: 'Query, metadata type, or derived-rule identifier.' },
  { sheet: 'All', name: 'extraction_status', type: 'status', description: 'Verified, Partial, Not Retrieved, Inaccessible, Not Applicable, Inferred, or Failed.' },
  { sheet: 'Permission Set Inventory', name: 'permission_set_id', type: 'text', description: 'Salesforce PermissionSet.Id.' },
  { sheet: 'Permission Set Inventory', name: 'label', type: 'text', description: 'PermissionSet.Label.' },
  { sheet: 'Permission Set Inventory', name: 'api_name', type: 'text', description: 'PermissionSet.Name (API name). Preserved exactly.' },
  { sheet: 'Permission Set Inventory', name: 'namespace', type: 'text', description: 'NamespacePrefix when present.' },
  { sheet: 'Permission Set Inventory', name: 'is_owned_by_profile', type: 'boolean', description: 'TRUE when this PermissionSet row represents a Profile.' },
  { sheet: 'Object Permissions', name: 'sobject_type', type: 'text', description: 'Object API name.' },
  { sheet: 'Object Permissions', name: 'permissions_create', type: 'boolean', description: 'Original Salesforce PermissionsCreate value, or NOT_RETRIEVED/INACCESSIBLE.' },
  { sheet: 'Object Permissions', name: 'permissions_read', type: 'boolean', description: 'Original Salesforce PermissionsRead value.' },
  { sheet: 'Object Permissions', name: 'permissions_edit', type: 'boolean', description: 'Original Salesforce PermissionsEdit value.' },
  { sheet: 'Object Permissions', name: 'permissions_delete', type: 'boolean', description: 'Original Salesforce PermissionsDelete value.' },
  { sheet: 'Object Permissions', name: 'permissions_view_all', type: 'boolean', description: 'PermissionsViewAllRecords.' },
  { sheet: 'Object Permissions', name: 'permissions_modify_all', type: 'boolean', description: 'PermissionsModifyAllRecords.' },
  { sheet: 'Field-Level Security', name: 'field', type: 'text', description: 'Field API name (Object.Field).' },
  { sheet: 'Field-Level Security', name: 'permissions_read', type: 'boolean', description: 'Field readable. Not inferred from object permissions.' },
  { sheet: 'Field-Level Security', name: 'permissions_edit', type: 'boolean', description: 'Field editable. Not inferred from object permissions.' },
  { sheet: 'Profile Object Permissions', name: 'profile_name', type: 'text', description: 'Profile name. Profile-level rows come from the profile-owned permission set and are matched across orgs by this name.' },
  { sheet: 'Profile Object Permissions', name: 'user_license', type: 'text', description: 'User license of the profile.' },
  { sheet: 'Profile Tab Settings', name: 'visibility', type: 'text', description: 'Tab visibility on the profile: DefaultOn, DefaultOff, or Hidden.' },
  { sheet: 'Public Groups', name: 'name', type: 'text', description: 'Public group label (Group.Name).' },
  { sheet: 'Public Groups', name: 'developer_name', type: 'text', description: 'Group.DeveloperName (API name).' },
  { sheet: 'Public Groups', name: 'id', type: 'text', description: 'Group.Id. Org-specific; do not compare across environments.' },
  { sheet: 'Public Group Membership', name: 'group_name', type: 'text', description: 'Public group (Group.Type = Regular) the user belongs to.' },
  { sheet: 'Public Group Membership', name: 'group_developer_name', type: 'text', description: 'Group.DeveloperName (API name).' },
  { sheet: 'Public Group Membership', name: 'membership', type: 'text', description: 'Direct when the user is a GroupMember of the group; Indirect when membership comes through another group, a role, or All Internal Users.' },
  { sheet: 'Public Group Membership', name: 'via', type: 'text', description: 'Chain of containers between the user and the group, for example "Role and subordinates: Sales Manager > Sales Team". Empty for direct membership.' },
  { sheet: 'Persona-Level Access Assessment', name: 'assessment_status', type: 'status', description: 'Verified, Partially Assessed, Not Verified, or Insufficient Metadata.' },
  { sheet: 'Persona-Level Access Assessment', name: 'granting_source', type: 'text', description: 'Profile, permission set, group, or sharing artifact that contributed the grant.' },
  { sheet: 'Persona-Level Access Assessment', name: 'limitations', type: 'text', description: 'Known gaps in the assessment method.' },
];
