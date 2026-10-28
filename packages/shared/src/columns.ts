const LABEL_OVERRIDES: Record<string, string> = {
  id: 'ID',
  ts: 'Timestamp',
  sobject_type: 'Object',
  qualified_api_name: 'Object API Name',
  field: 'Field API Name',
  api_name: 'API Name',
  permissions_create: 'Create',
  permissions_read: 'Read',
  permissions_edit: 'Edit',
  permissions_delete: 'Delete',
  permissions_view_all: 'View All Records',
  permissions_modify_all: 'Modify All Records',
  is_owned_by_profile: 'Owned By Profile',
  is_profile: 'Is Profile',
  is_muting: 'Is Muting',
  is_default: 'Is Default',
  internal_sharing_model: 'Internal Sharing (OWD)',
  external_sharing_model: 'External Sharing (OWD)',
  item_type: 'Item Type',
  user_name: 'User',
  group_name: 'Public Group',
  group_developer_name: 'Group API Name',
  via: 'Membership Path',
};

const ACRONYMS: Record<string, string> = {
  id: 'ID',
  ids: 'IDs',
  api: 'API',
  fls: 'FLS',
  owd: 'OWD',
  psg: 'PSG',
  url: 'URL',
  sobject: 'SObject',
  csv: 'CSV',
  xlsx: 'XLSX',
  soql: 'SOQL',
  vf: 'VF',
  mcp: 'MCP',
};

/** Human-readable column header for a snake_case export column name. */
export function columnLabel(name: string): string {
  const override = LABEL_OVERRIDES[name];
  if (override) return override;
  return name
    .split('_')
    .filter(Boolean)
    .map((w) => ACRONYMS[w.toLowerCase()] ?? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

/** Labels for a header row; duplicates are disambiguated with the API column name. */
export function columnLabels(names: string[]): string[] {
  const labels = names.map(columnLabel);
  return labels.map((l, i) => (labels.indexOf(l) !== i || labels.lastIndexOf(l) !== i ? `${l} (${names[i]})` : l));
}
