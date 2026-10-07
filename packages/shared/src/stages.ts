export const STAGES = [
  { id: 'connection_validation', label: 'Connection validation' },
  { id: 'metadata_discovery', label: 'Metadata discovery' },
  { id: 'persona_mapping', label: 'Persona mapping' },
  { id: 'permission_extraction', label: 'Permission extraction' },
  { id: 'sharing_extraction', label: 'Sharing configuration extraction' },
  { id: 'effective_access', label: 'Effective-access assessment' },
  { id: 'normalization', label: 'Data normalization' },
  { id: 'validation', label: 'Validation and reconciliation' },
  { id: 'excel_generation', label: 'Excel generation' },
  { id: 'csv_generation', label: 'CSV generation' },
  { id: 'final_report', label: 'Final report' },
] as const;

export type StageId = (typeof STAGES)[number]['id'];
export type StageStatus = 'Pending' | 'Running' | 'Completed' | 'Completed with warnings' | 'Failed' | 'Skipped' | 'Cancelled';
