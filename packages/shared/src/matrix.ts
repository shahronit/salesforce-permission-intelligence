import { z } from 'zod';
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
  /** One column per subject; the header is the subject name. */
  subjectColumns: z.array(headerName).min(1).max(300),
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
  addMissingRows: z.boolean().default(true),
});
export type BlockSheetConfig = z.infer<typeof blockSheetSchema>;

export const longSheetSchema = validationSheetSchema.extend({ layout: z.literal('long').default('long') });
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
  sheets: z.array(matrixSheetSchema).min(1).max(50),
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
    .trim()
    .transform((s) => s.toUpperCase())
    .refine((s) => JIRA_KEY.test(s), 'Enter a Jira ticket key such as PROJ-123'),
  /** Check against this completed run instead of extracting again. */
  runId: z.string().min(1).optional(),
});

export const MATRIX_SYNC_STATUSES = ['Queued', 'Extracting', 'Comparing', 'Writing', 'Completed', 'Failed'] as const;
export type MatrixSyncStatus = (typeof MATRIX_SYNC_STATUSES)[number];
