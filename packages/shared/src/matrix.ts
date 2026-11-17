import { z } from 'zod';
import { appScopeSchema } from './schemas.js';
import { validationSheetSchema } from './validation.js';

const secret = z.string().trim().min(1).max(20_000);

export const jiraConfigSchema = z.object({
  baseUrl: z
    .string()
    .trim()
    .url()
    .max(300)
    .refine((u) => u.startsWith('https://'), 'Use the https:// address of your Jira site'),
  /** cloud: email + API token (Basic). pat: Jira Data Center personal access token (Bearer). */
  authType: z.enum(['cloud', 'pat']).default('cloud'),
  email: z.string().trim().max(200).optional().default(''),
  /** Omit to keep the token that is already saved. */
  token: secret.optional(),
  pollMinutes: z.number().int().min(1).max(120).default(5),
});
export type JiraConfigInput = z.infer<typeof jiraConfigSchema>;

export const googleConfigSchema = z.object({
  /** A service account key file, or a gcloud application-default credentials file (JSON). */
  serviceAccountJson: secret.optional(),
});

/** Google Cloud project billed for Sheets API calls made with a user's gcloud login. */
export const googleQuotaProject = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, 'Enter a Google Cloud project ID, such as my-project-123');

export const googleLoginSchema = z.object({
  /** Import the login gcloud already saved on this computer instead of starting a new sign-in. */
  useExisting: z.boolean().default(false),
  quotaProject: googleQuotaProject.optional().or(z.literal('')),
  /** OAuth client file (Desktop app) for organizations where Google blocks the gcloud sign-in app. */
  oauthClientJson: secret.optional(),
});
export type GoogleLoginInput = z.infer<typeof googleLoginSchema>;

export const microsoftConfigSchema = z.object({
  tenantId: z.string().trim().min(1).max(100),
  clientId: z.string().trim().min(1).max(100),
  /** Omit to keep the saved secret. */
  clientSecret: secret.optional(),
});

export const MATRIX_SOURCE_KINDS = ['google', 'sharepoint', 'upload_xlsx', 'upload_csv'] as const;
export type MatrixSourceKind = (typeof MATRIX_SOURCE_KINDS)[number];

/** Org-inventory tabs the generator can add when the source file does not already have them. */
export const ORG_MATRIX_TABS = [
  { id: 'profiles', title: 'Profiles' },
  { id: 'permission_sets', title: 'Permission Sets' },
  { id: 'permission_set_groups', title: 'Permission Set Groups' },
  { id: 'personas', title: 'Personas' },
  { id: 'roles', title: 'Roles' },
] as const;
export type OrgMatrixTabId = (typeof ORG_MATRIX_TABS)[number]['id'];
export const ORG_MATRIX_TAB_IDS = ORG_MATRIX_TABS.map((t) => t.id) as unknown as [OrgMatrixTabId, ...OrgMatrixTabId[]];

/** Access types that can be laid out as a matrix: one row per item, one column per subject. */
export const WIDE_ACCESS_TYPES = [
  'object_permissions',
  'field_permissions',
  'system_permissions',
  'tab_settings',
  'setup_access',
  'record_types',
  'assignments',
  'public_groups',
] as const;

const headerName = z.string().min(1).max(200);

export const wideSheetSchema = z.object({
  layout: z.literal('wide'),
  sheetName: z.string().min(1).max(200),
  include: z.boolean().default(true),
  accessType: z.enum(WIDE_ACCESS_TYPES),
  subjectType: z.enum(['profile', 'permission_set', 'user', 'persona']),
  /** Column naming the object, field, permission, tab, entity, record type, permission set, or group. */
  itemColumn: headerName,
  /** Object column, for field and record type matrices whose item column holds only the field or record type name. */
  objectColumn: headerName.optional(),
  /** One column per subject; the header is the subject name. When subjectsAsRows, these headers are the items (objects). */
  subjectColumns: z.array(headerName).min(1).max(300),
  /** Each row is a subject (persona/profile) and each subjectColumns header is an object — Pentair Persona (CRUD) style. */
  subjectsAsRows: z.boolean().optional(),
  /** Add rows for items the org grants that the sheet does not list. */
  addMissingRows: z.boolean().optional(),
});
export type WideSheetConfig = z.infer<typeof wideSheetSchema>;

export const BLOCK_SUBJECT_TYPES = ['persona', 'profile', 'permission_set', 'permission_set_group', 'role', 'user'] as const;
export type BlockSubjectType = (typeof BLOCK_SUBJECT_TYPES)[number];

/**
 * Object level access matrix: one block of columns per subject (C, R, U, D, View All, Edit All, FLS) under
 * rows naming the subjects (Persona, Profile, ...), and one row per object or object record type.
 */
export const blockSheetSchema = z.object({
  layout: z.literal('blocks'),
  sheetName: z.string().min(1).max(200),
  include: z.boolean().default(true),
  subjectType: z.enum(BLOCK_SUBJECT_TYPES),
  /** Sheet row (1-based) holding one subject name per block. */
  subjectRow: z.number().int().min(1).max(200),
  /** Row name to "Object" or "Object.RecordTypeDeveloperName"; "" leaves the row unchecked. Other rows are matched automatically. */
  rowMap: z.record(z.string().max(300), z.string().trim().max(300)).default({}),
  /** Add rows for objects the org grants that the sheet does not list. */
  addMissingRows: z.boolean().optional(),
});
export type BlockSheetConfig = z.infer<typeof blockSheetSchema>;

export const longSheetSchema = validationSheetSchema.extend({
  layout: z.literal('long').default('long'),
  addMissingRows: z.boolean().optional(),
});
export const matrixSheetSchema = z.union([wideSheetSchema, blockSheetSchema, longSheetSchema]);
export type MatrixSheetConfig = z.infer<typeof matrixSheetSchema>;

export const JIRA_KEY = /^[A-Z][A-Z0-9_]{0,30}-\d{1,9}$/;

export const matrixLinkSchema = z.object({
  name: z.string().trim().min(1).max(120),
  sourceKind: z.enum(MATRIX_SOURCE_KINDS),
  /** Sheet URL for Google and SharePoint, or the upload id returned by the preview. */
  sourceRef: z.string().trim().min(1).max(2000),
  sourceTitle: z.string().trim().max(300).optional().default(''),
  environmentId: z.string().min(1),
  /** Copy the scope and categories of this earlier run; otherwise the default categories for the whole org. */
  scopeFromRunId: z.string().min(1).nullable().optional(),
  /** Limit extraction to objects and fields on this Lightning app's tabs. Combined with a copied run's scope when both are set. */
  app: appScopeSchema.nullable().optional(),
  sheets: z.array(matrixSheetSchema).min(1).max(50),
  /** Add Extra-in-org rows on mapped tabs. Off by default so the copy stays an exact layout match. */
  addMissingRows: z.boolean().default(false),
  /** Org inventory tabs to create when they are not already in the file. Empty means do not add any. */
  addMissingTabs: z.array(z.enum(ORG_MATRIX_TAB_IDS)).max(5).default([]),
  jiraJql: z.string().trim().max(2000).optional().default(''),
  triggerStatus: z.string().trim().min(1).max(100).default('Ready for QA'),
  /** Jira emails, account IDs, or display names allowed to trigger a sync. Empty means anyone. */
  allowedMovers: z.array(z.string().trim().min(1).max(200)).max(100).default([]),
  commentOnTicket: z.boolean().default(false),
  enabled: z.boolean().default(true),
});
export type MatrixLinkInput = z.infer<typeof matrixLinkSchema>;

export const matrixRunSchema = z.object({
  ticketKey: z
    .string()
    .optional()
    .default('')
    .transform((s) => s.trim().toUpperCase())
    .refine((s) => s === '' || JIRA_KEY.test(s), 'Enter a Jira ticket key such as PROJ-123'),
  /** Check against this completed run instead of extracting again. */
  runId: z.string().min(1).optional(),
});

export const MATRIX_SYNC_STATUSES = ['Queued', 'Extracting', 'Comparing', 'Writing', 'Completed', 'Failed'] as const;
export type MatrixSyncStatus = (typeof MATRIX_SYNC_STATUSES)[number];

/** Org identity found in a matrix workbook (About / Read Me labels, or a Salesforce org Id anywhere in the grid). */
export type SheetOrgHint = { orgIds: string[]; orgNames: string[] };

export function normalizeOrgId(id: string) {
  const s = id.trim().toUpperCase();
  return s.length >= 15 ? s.slice(0, 15) : s;
}

/**
 * Warning when the sheet names a different org than the connected one. Null when the sheet has no org identity,
 * or when it matches. Does not block a sync.
 */
export function sheetOrgMismatch(
  sheet: SheetOrgHint | null | undefined,
  env: { verified_org_id?: string | null; org_name?: string | null; alias?: string | null; label?: string | null } | null | undefined,
): string | null {
  if (!sheet || (!sheet.orgIds.length && !sheet.orgNames.length) || !env) return null;
  const connectedId = env.verified_org_id ? normalizeOrgId(env.verified_org_id) : '';
  const connectedName = (env.org_name ?? '').trim();
  const connected =
    [connectedName || env.alias, env.label, connectedId ? `org ID ${connectedId}` : null].filter(Boolean).join(', ') || 'the connected org';

  let mismatch = false;
  if (sheet.orgIds.length && connectedId) {
    mismatch = !sheet.orgIds.some((id) => normalizeOrgId(id) === connectedId);
  } else if (!sheet.orgIds.length && sheet.orgNames.length && connectedName) {
    const cn = connectedName.toLowerCase();
    mismatch = !sheet.orgNames.some((n) => {
      const s = n.toLowerCase();
      return s === cn || s.includes(cn) || cn.includes(s);
    });
  }
  if (!mismatch) return null;

  const sheetDesc = sheet.orgIds.length
    ? sheet.orgNames[0]
      ? `${sheet.orgNames[0]} (org ID ${sheet.orgIds[0]})`
      : `org ID ${sheet.orgIds[0]}`
    : sheet.orgNames[0] ?? 'another org';
  return `Results may be affected because the org and the sheet are different. The sheet appears to be for ${sheetDesc}, while this link uses ${connected}.`;
}
