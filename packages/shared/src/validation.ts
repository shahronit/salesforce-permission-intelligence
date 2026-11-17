import { z } from 'zod';

export type ValidationFieldKind = 'subject' | 'subject_type' | 'text' | 'flag' | 'value';

export type ValidationField = {
  id: string;
  label: string;
  kind: ValidationFieldKind;
  required?: boolean;
  /** Lower-case header names that map to this field automatically. */
  synonyms: string[];
  help?: string;
};

export type AccessTypeDef = {
  id: string;
  label: string;
  /** Extraction category that must have been retrieved for the check to be meaningful. */
  coverage: string[];
  fields: ValidationField[];
  /** At least one of these fields must be mapped. */
  requireOneOf?: string[];
  /** Subject types this access type can be checked for. */
  subjects: SubjectType[];
  example: Record<string, string>;
};

export const SUBJECT_TYPES = [
  { id: 'profile', label: 'Profile' },
  { id: 'permission_set', label: 'Permission set' },
  { id: 'user', label: 'User' },
  { id: 'persona', label: 'Persona' },
] as const;
export type SubjectType = (typeof SUBJECT_TYPES)[number]['id'];

const SUBJECT: ValidationField = {
  id: 'subject',
  label: 'Profile, permission set, user, or persona',
  kind: 'subject',
  required: true,
  synonyms: [
    'profile name', 'profile', 'permission set name', 'permission set', 'permission set api name', 'parent name',
    'username', 'user', 'user name', 'persona', 'persona name', 'subject', 'assignee username', 'name',
  ],
};
const SUBJECT_TYPE: ValidationField = {
  id: 'subject_type',
  label: 'Subject type column (Profile, Permission set, User, Persona)',
  kind: 'subject_type',
  synonyms: ['subject type', 'type of subject', 'holder type', 'source kind'],
};
const OBJECT: ValidationField = {
  id: 'object',
  label: 'Object API name',
  kind: 'text',
  synonyms: ['object', 'objects', 'sobject', 'sobject type', 'object api name', 'object name'],
};
const flag = (id: string, label: string, synonyms: string[]): ValidationField => ({ id, label, kind: 'flag', synonyms });

const ALL_SUBJECTS: SubjectType[] = ['profile', 'permission_set', 'user', 'persona'];
const PEOPLE: SubjectType[] = ['user', 'persona'];

export const ACCESS_TYPES: AccessTypeDef[] = [
  {
    id: 'object_permissions',
    label: 'Object permissions',
    coverage: ['object_permissions'],
    fields: [
      SUBJECT,
      SUBJECT_TYPE,
      { ...OBJECT, required: true },
      flag('create', 'Create', ['create', 'permissions create', 'c']),
      flag('read', 'Read', ['read', 'permissions read', 'r']),
      flag('edit', 'Edit', ['edit', 'permissions edit', 'e', 'u', 'update']),
      flag('delete', 'Delete', ['delete', 'permissions delete', 'd']),
      flag('view_all', 'View All Records', ['view all records', 'view all', 'permissions view all']),
      flag('modify_all', 'Modify All Records', ['modify all records', 'modify all', 'permissions modify all']),
    ],
    requireOneOf: ['create', 'read', 'edit', 'delete', 'view_all', 'modify_all'],
    subjects: ALL_SUBJECTS,
    example: { subject: 'Standard User', object: 'Account', create: 'TRUE', read: 'TRUE', edit: 'TRUE', delete: 'FALSE', view_all: 'FALSE', modify_all: 'FALSE' },
  },
  {
    id: 'field_permissions',
    label: 'Field-level security',
    coverage: ['field_level_security'],
    fields: [
      SUBJECT,
      SUBJECT_TYPE,
      OBJECT,
      {
        id: 'field',
        label: 'Field (Object.Field or field API name)',
        kind: 'text',
        required: true,
        synonyms: ['field api name', 'field', 'field name', 'field api'],
      },
      flag('read', 'Read', ['read', 'readable', 'permissions read']),
      flag('edit', 'Edit', ['edit', 'editable', 'permissions edit']),
    ],
    requireOneOf: ['read', 'edit'],
    subjects: ALL_SUBJECTS,
    example: { subject: 'Standard User', object: 'Account', field: 'Account.AnnualRevenue', read: 'TRUE', edit: 'FALSE' },
  },
  {
    id: 'system_permissions',
    label: 'System permissions',
    coverage: ['system_permissions'],
    fields: [
      SUBJECT,
      SUBJECT_TYPE,
      { id: 'permission', label: 'Permission name', kind: 'text', required: true, synonyms: ['permission name', 'permission', 'system permission', 'user permission'] },
      flag('granted', 'Granted (blank column means expected granted)', ['granted', 'enabled', 'value', 'has permission']),
    ],
    subjects: ALL_SUBJECTS,
    example: { subject: 'Standard User', permission: 'ApiEnabled', granted: 'TRUE' },
  },
  {
    id: 'tab_settings',
    label: 'Tab visibility',
    coverage: ['application_tab_access'],
    fields: [
      SUBJECT,
      SUBJECT_TYPE,
      { id: 'tab', label: 'Tab name', kind: 'text', required: true, synonyms: ['tab name', 'tab', 'tab api name'] },
      {
        id: 'visibility',
        label: 'Visibility (DefaultOn, DefaultOff, Hidden)',
        kind: 'value',
        synonyms: ['visibility', 'tab visibility', 'setting'],
      },
    ],
    subjects: ALL_SUBJECTS,
    example: { subject: 'Standard User', tab: 'standard-Account', visibility: 'DefaultOn' },
  },
  {
    id: 'setup_access',
    label: 'Apex, Visualforce, custom permission, and app access',
    coverage: ['apex_class_access', 'visualforce_page_access', 'custom_permissions', 'application_tab_access'],
    fields: [
      SUBJECT,
      SUBJECT_TYPE,
      {
        id: 'entity_type',
        label: 'Type (ApexClass, ApexPage, CustomPermission, TabSet)',
        kind: 'text',
        synonyms: ['setup entity type', 'entity type', 'type', 'access type'],
      },
      {
        id: 'entity_name',
        label: 'Setup entity name',
        kind: 'text',
        required: true,
        synonyms: ['setup entity name', 'entity name', 'class name', 'apex class', 'page name', 'visualforce page', 'custom permission', 'app name', 'app'],
      },
      flag('enabled', 'Enabled (blank column means expected enabled)', ['enabled', 'granted', 'has access']),
    ],
    subjects: ALL_SUBJECTS,
    example: { subject: 'Standard User', entity_type: 'ApexClass', entity_name: 'AccountController', enabled: 'TRUE' },
  },
  {
    id: 'record_types',
    label: 'Record type visibility',
    coverage: ['record_type_permissions'],
    fields: [
      SUBJECT,
      SUBJECT_TYPE,
      OBJECT,
      {
        id: 'record_type',
        label: 'Record type (developer name or Object.DeveloperName)',
        kind: 'text',
        required: true,
        synonyms: ['developer name', 'record type', 'record type developer name', 'record type name'],
      },
      flag('visible', 'Visible (blank column means expected visible)', ['visible', 'available']),
      flag('default', 'Default', ['is default', 'default']),
    ],
    subjects: ['profile', 'permission_set'],
    example: { subject: 'Standard User', object: 'Account', record_type: 'Business', visible: 'TRUE', default: 'FALSE' },
  },
  {
    id: 'assignments',
    label: 'Permission set or group assignment',
    coverage: ['user_assignments'],
    fields: [
      SUBJECT,
      SUBJECT_TYPE,
      {
        id: 'permission_set',
        label: 'Permission set or group (API name or label)',
        kind: 'text',
        required: true,
        synonyms: ['permission set or group', 'permission set name', 'permission set', 'permission set group', 'assigned permission set'],
      },
      flag('assigned', 'Assigned (blank column means expected assigned)', ['assigned', 'has assignment']),
    ],
    subjects: PEOPLE,
    example: { subject: 'jane.doe@example.com', permission_set: 'Sales_Base', assigned: 'TRUE' },
  },
  {
    id: 'public_groups',
    label: 'Public group membership',
    coverage: ['roles_public_groups'],
    fields: [
      SUBJECT,
      SUBJECT_TYPE,
      {
        id: 'group',
        label: 'Public group (name or API name)',
        kind: 'text',
        required: true,
        synonyms: ['public group', 'group api name', 'group name', 'group'],
      },
      flag('member', 'Member (blank column means expected member)', ['member', 'is member', 'membership expected']),
    ],
    subjects: PEOPLE,
    example: { subject: 'jane.doe@example.com', group: 'Sales_Team', member: 'TRUE' },
  },
  {
    id: 'user_role',
    label: 'Role',
    coverage: [],
    fields: [
      SUBJECT,
      SUBJECT_TYPE,
      { id: 'role', label: 'Role (name or developer name)', kind: 'text', required: true, synonyms: ['role', 'user role', 'role name', 'role developer name'] },
      flag('has_role', 'Has role (blank column means expected)', ['has role', 'role assigned']),
    ],
    subjects: PEOPLE,
    example: { subject: 'jane.doe@example.com', role: 'Sales Manager', has_role: 'TRUE' },
  },
  {
    id: 'user_profile',
    label: 'Profile assignment',
    coverage: [],
    fields: [
      SUBJECT,
      SUBJECT_TYPE,
      { id: 'profile', label: 'Profile name', kind: 'text', required: true, synonyms: ['profile', 'profile name', 'assigned profile', 'user profile'] },
      flag('has_profile', 'Has profile (blank column means expected)', ['has profile', 'profile assigned']),
    ],
    subjects: PEOPLE,
    example: { subject: 'jane.doe@example.com', profile: 'Standard User', has_profile: 'TRUE' },
  },
];

export function accessTypeDef(id: string): AccessTypeDef | undefined {
  return ACCESS_TYPES.find((a) => a.id === id);
}

export function normalizeHeader(h: string) {
  return h.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Maps sheet headers to the access type's fields by synonym. Each header is used at most once. */
export function guessMapping(def: AccessTypeDef, headers: string[]): Record<string, string> {
  const norm = headers.map(normalizeHeader);
  const used = new Set<number>();
  const mapping: Record<string, string> = {};
  // Specific fields first, so a generic subject synonym such as "permission set name" does not take a column
  // that names the assigned permission set.
  const ordered = [...def.fields.filter((f) => f.kind !== 'subject'), ...def.fields.filter((f) => f.kind === 'subject')];
  for (const field of ordered) {
    for (const syn of field.synonyms) {
      const idx = norm.findIndex((h, i) => !used.has(i) && h === syn);
      if (idx >= 0) {
        used.add(idx);
        mapping[field.id] = headers[idx];
        break;
      }
    }
  }
  return mapping;
}

/** Problems that stop a sheet from being checked with this mapping, or an empty list. */
export function mappingProblems(
  def: AccessTypeDef,
  cfg: { subjectType: SubjectType | 'column' | ''; mapping: Record<string, string> },
  headers: string[],
): string[] {
  const problems: string[] = [];
  const known = new Set(def.fields.map((f) => f.id));
  for (const [field, header] of Object.entries(cfg.mapping)) {
    if (!known.has(field)) problems.push(`Unknown field "${field}" for ${def.label}`);
    else if (!headers.includes(header)) problems.push(`Column "${header}" is not in the sheet`);
  }
  for (const f of def.fields) {
    if (f.required && !cfg.mapping[f.id]) problems.push(`Map a column to "${f.label}"`);
  }
  if (def.requireOneOf && !def.requireOneOf.some((id) => cfg.mapping[id])) {
    const labels = def.fields.filter((f) => def.requireOneOf!.includes(f.id)).map((f) => f.label);
    problems.push(`Map at least one of: ${labels.join(', ')}`);
  }
  if (!cfg.subjectType) problems.push('Choose what the subject column contains');
  else if (cfg.subjectType === 'column') {
    if (!cfg.mapping.subject_type) problems.push('Map the subject type column, or choose a fixed subject type');
  } else if (!def.subjects.includes(cfg.subjectType)) {
    const allowed = SUBJECT_TYPES.filter((s) => def.subjects.includes(s.id)).map((s) => s.label);
    problems.push(`${def.label} can only be checked for: ${allowed.join(', ')}`);
  }
  return problems;
}

export const VALIDATION_RESULTS = [
  'Match',
  'Mismatch',
  'Missing in org',
  'Extra in org',
  'Needs review',
  'Not in this run',
  'Subject not found',
] as const;
export type ValidationResult = (typeof VALIDATION_RESULTS)[number];

const headerName = z.string().min(1).max(200);

export const validationSheetSchema = z.object({
  sheetName: z.string().min(1).max(200),
  include: z.boolean().default(true),
  accessType: z.string().min(1).max(60),
  /** A fixed subject type for every row, or "column" to read it from the mapped subject_type column. */
  subjectType: z.enum(['profile', 'permission_set', 'user', 'persona', 'column']),
  /** Access-type field id to sheet header. */
  mapping: z.record(z.string().regex(/^[a-z_]+$/).max(40), headerName),
});
export type ValidationSheetConfig = z.infer<typeof validationSheetSchema>;

export const validationCheckSchema = z.object({
  name: z.string().trim().max(120).optional(),
  sheets: z.array(validationSheetSchema).min(1).max(50),
});
export type ValidationCheckBody = z.infer<typeof validationCheckSchema>;
