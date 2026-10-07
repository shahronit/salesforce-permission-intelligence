/** Record- and category-level verification states. Never collapse these into true/false or empty. */
export const EXTRACTION_STATUSES = [
  'Verified',
  'Partial',
  'Not Retrieved',
  'Inaccessible',
  'Not Applicable',
  'Inferred',
  'Failed',
] as const;
export type ExtractionStatus = (typeof EXTRACTION_STATUSES)[number];

/**
 * Tri-state-plus boolean representation used in every permission column.
 * A missing value is never rendered as FALSE.
 */
export const BOOL_VALUES = ['TRUE', 'FALSE', 'NOT_RETRIEVED', 'INACCESSIBLE', 'NOT_APPLICABLE', 'UNKNOWN'] as const;
export type BoolValue = (typeof BOOL_VALUES)[number];

export const ASSESSMENT_STATUSES = ['Verified', 'Partially Assessed', 'Not Verified', 'Insufficient Metadata'] as const;
export type AssessmentStatus = (typeof ASSESSMENT_STATUSES)[number];

export const RUN_STATUSES = [
  'Queued',
  'Running',
  'Completed',
  'Completed with exceptions',
  'Failed',
  'Cancelling',
  'Cancelled',
  'Interrupted',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const ACTIVE_RUN_STATUSES: RunStatus[] = ['Queued', 'Running', 'Cancelling'];

export type CompletenessStatus = 'Complete' | 'Partial' | 'Incomplete' | 'Not Assessed';

export const SOURCE_CHANNELS = ['MCP', 'REST', 'BULK', 'TOOLING', 'METADATA', 'DERIVED', 'LOCAL', 'FIXTURE'] as const;
export type SourceChannel = (typeof SOURCE_CHANNELS)[number];

export function toBool(value: unknown): BoolValue {
  if (value === true || value === 'true' || value === 'TRUE') return 'TRUE';
  if (value === false || value === 'false' || value === 'FALSE') return 'FALSE';
  return 'UNKNOWN';
}
