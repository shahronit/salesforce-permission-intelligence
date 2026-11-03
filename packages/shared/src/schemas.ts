import { z } from 'zod';
import { DEFAULT_CATEGORY_IDS } from './categories.js';

export const personaModeSchema = z.enum(['both', 'business', 'assignments']);
export type PersonaMode = z.infer<typeof personaModeSchema>;

export const outputFormatSchema = z.enum(['xlsx', 'csv', 'both']);
export type OutputFormat = z.infer<typeof outputFormatSchema>;

export const environmentLabelSchema = z.enum(['Production', 'Sandbox', 'Unknown']);
export type EnvironmentLabel = z.infer<typeof environmentLabelSchema>;

export const SF_ID_PATTERN = /^[a-zA-Z0-9]{15,18}$/;
export const SF_API_NAME_PATTERN = /^[A-Za-z0-9_]+$/;
export const sfIdSchema = z.string().regex(SF_ID_PATTERN, 'Invalid Salesforce ID');
export const sfApiNameSchema = z.string().max(255).regex(SF_API_NAME_PATTERN, 'Invalid API name');

export const appScopeSchema = z.object({
  definitionId: sfIdSchema,
  applicationId: sfIdSchema.nullable().default(null),
  developerName: sfApiNameSchema,
  label: z.string().max(255),
  objectApiNames: z.array(sfApiNameSchema).max(500).default([]),
  tabNames: z.array(z.string().max(255).regex(/^[A-Za-z0-9_\-]+$/, 'Invalid tab name')).max(500).default([]),
});
export type AppScope = z.infer<typeof appScopeSchema>;

export const runScopeSchema = z.object({
  /** Org the IDs below were looked up in. Other orgs are matched by name, never by ID. */
  orgId: sfIdSchema.nullable().default(null),
  userIds: z.array(sfIdSchema).max(200).default([]),
  users: z
    .array(z.object({ id: sfIdSchema, name: z.string().max(255), username: z.string().max(255) }))
    .max(200)
    .default([]),
  permissionSetIds: z.array(sfIdSchema).max(2000).default([]),
  permissionSetNames: z.array(sfApiNameSchema).max(2000).default([]),
  profileNames: z.array(z.string().max(255)).max(500).default([]),
  app: appScopeSchema.nullable().optional(),
}).refine((s) => s.userIds.length === 0 || s.permissionSetIds.length > 0, {
  message: 'Select at least one permission set for the selected users',
  path: ['permissionSetIds'],
});
export type RunScope = z.infer<typeof runScopeSchema>;

export function isScoped(scope: RunScope | null | undefined): scope is RunScope {
  return !!scope && (scope.userIds.length > 0 || scope.permissionSetIds.length > 0 || !!scope.app);
}

export function describeScope(scope: RunScope | null | undefined): string {
  if (!isScoped(scope)) return 'Full org inventory';
  const parts: string[] = [];
  if (scope.userIds.length) parts.push(`${scope.userIds.length} user(s)`);
  if (scope.permissionSetIds.length) parts.push(`${scope.permissionSetIds.length} permission set(s)`);
  if (scope.app) parts.push(`app ${scope.app.label} (${scope.app.objectApiNames.length} object(s))`);
  return `Scoped extraction - not a full org inventory: ${parts.join(', ')}`;
}

const PERSONA_RUN = /^user persona\s*-\s*(.+)$/i;
const MIXED_PERSONA_RUN = /\+\d+\s+more$/i;

/** Suggested run name, for example "User persona - Field Technician", from the selected users' common title. */
export function suggestRunName(
  users: Array<{ name: string; title?: string | null }>,
  appLabel?: string | null,
): string {
  if (users.length) {
    const titles = [...new Set(users.map((u) => (u.title ?? '').trim()).filter(Boolean))];
    if (titles.length === 1) return `User persona - ${titles[0]}`;
    const first = users[0].title?.trim() || users[0].name;
    return users.length === 1 ? `User persona - ${first}` : `User persona - ${first} +${users.length - 1} more`;
  }
  if (appLabel) return `App - ${appLabel}`;
  return 'Full org inventory';
}

/** Persona from a run named "User persona - X". Mixed titles ("X +N more") are not a single persona. */
export function personaNameFromRun(name: string | null | undefined): string | null {
  const m = PERSONA_RUN.exec((name ?? '').trim());
  if (!m) return null;
  const rest = m[1].trim();
  if (!rest || MIXED_PERSONA_RUN.test(rest)) return null;
  return rest;
}

function personaKey(value: string) {
  return value.replace(PERSONA_RUN, '$1').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** True when a sheet subject (column, block, or row) is the same persona as the extraction run. */
export function subjectsMatchPersona(subject: string, persona: string): boolean {
  const a = personaKey(subject);
  const b = personaKey(persona);
  return Boolean(a && b && a === b);
}

/**
 * When an extraction is for one persona, keep only that persona's subjects from the workbook.
 * Other personas are skipped so they are not compared or updated. Permission set / profile
 * subjects that are not this persona stay as they are (the whole matrix is still checked).
 */
export function filterSubjectsToPersona(
  subjects: string[],
  persona: string | null | undefined,
  subjectType?: string | null,
): { keep: string[]; skipped: string[]; personaMissing: boolean } {
  if (!persona) return { keep: subjects, skipped: [], personaMissing: false };
  const matching = subjects.filter((s) => subjectsMatchPersona(s, persona));
  if (matching.length) {
    const keepSet = new Set(matching);
    return { keep: matching, skipped: subjects.filter((s) => !keepSet.has(s)), personaMissing: false };
  }
  if (subjectType === 'persona') return { keep: [], skipped: subjects, personaMissing: true };
  return { keep: subjects, skipped: [], personaMissing: false };
}

export function personaScopeMessage(persona: string) {
  return `This extraction is for persona "${persona}". When the workbook lists that persona (as a column, block, or row), only that persona is compared and written back: match leaves the cell, unmatch updates it, extra org rows are added only if you chose that option, and changes are marked sky blue. Other personas are left unchanged.`;
}

export const runNameSchema = z.string().trim().max(120);

export const runConfigSchema = z.object({
  name: runNameSchema.optional(),
  environmentIds: z.array(z.string().min(1)).min(1),
  personaMode: personaModeSchema.default('both'),
  categories: z.array(z.string()).default([...DEFAULT_CATEGORY_IDS]),
  includeUnassignedPermissionSets: z.boolean().default(true),
  includeInactiveUsers: z.boolean().default(false),
  includeDataDictionary: z.boolean().default(true),
  runValidation: z.boolean().default(true),
  compareEnvironments: z.boolean().default(false),
  generateEffectiveAccess: z.boolean().default(true),
  outputFormat: outputFormatSchema.default('both'),
  zipCsv: z.boolean().default(true),
  sampleRecordAccessChecks: z.boolean().default(true),
  scope: runScopeSchema.nullable().optional(),
});
export type RunConfig = z.infer<typeof runConfigSchema>;

export const loginSchema = z.object({
  password: z.string().min(8).max(200),
});

export const setupSchema = z.object({
  password: z.string().min(8).max(200),
  confirmPassword: z.string().min(8).max(200),
}).refine((v) => v.password === v.confirmPassword, { message: 'Passwords do not match', path: ['confirmPassword'] });

export const environmentCreateSchema = z.object({
  alias: z.string().min(1).max(120),
  label: environmentLabelSchema,
});

export const personaSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).optional().default(''),
  businessRole: z.string().max(200).optional().default(''),
  mappingCriteria: z.string().max(2000).optional().default(''),
});

export const personaMappingSchema = z.object({
  personaId: z.string().min(1),
  subjectType: z.enum(['user', 'profile', 'permission_set', 'permission_set_group']),
  subjectId: z.string().optional(),
  subjectName: z.string().min(1),
  criteria: z.string().optional(),
  evidence: z.unknown().optional(),
});

export const scheduleSchema = z.object({
  name: z.string().min(1).max(120),
  cron: z.string().min(1),
  timezone: z.string().default('UTC'),
  enabled: z.boolean().default(true),
  config: runConfigSchema,
});

export const exportRequestSchema = z.object({
  format: z.enum(['xlsx', 'csv', 'zip']),
  sheets: z
    .array(z.object({ key: z.string().regex(/^[a-z0-9_]+$/).max(80), columns: z.array(z.string().regex(/^[a-z0-9_]+$/).max(80)).min(1).max(100) }))
    .min(1)
    .max(100),
  includeScope: z.boolean().default(false),
  includeDictionary: z.boolean().default(false),
});
export type ExportRequestBody = z.infer<typeof exportRequestSchema>;

export const comparisonCreateSchema = z.object({
  /** Baseline org run, for example Production. */
  productionRunId: z.string().min(1),
  /** Org run checked against the baseline, for example UAT or Dev. */
  sandboxRunId: z.string().min(1),
  leftLabel: z.string().max(40).optional(),
  rightLabel: z.string().max(40).optional(),
  name: z.string().max(120).optional(),
  category: z.string().optional(),
  personaId: z.string().optional(),
  objectApiName: z.string().optional(),
  permissionSetName: z.string().optional(),
});

export const pagedQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
  q: z.string().optional(),
  objectApiName: z.string().optional(),
  permissionSetName: z.string().optional(),
  personaId: z.string().optional(),
  status: z.string().optional(),
  sort: z.string().optional(),
  dir: z.enum(['asc', 'desc']).optional(),
});
