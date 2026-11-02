import { accessTypeDef, filterSubjectsToPersona, normalizeHeader, WIDE_ACCESS_TYPES, type ValidationSheetConfig, type WideSheetConfig } from '@spi/shared';
import { parseFlag } from '../validation/check.js';
import type { ParsedSheet } from '../validation/parseUpload.js';
import {
  detectCrudStyle,
  detectFlagStyle,
  detectFlsStyle,
  formatCrud,
  formatFlag,
  formatFls,
  parseCrud,
  parseFls,
} from './values.js';

type WideType = (typeof WIDE_ACCESS_TYPES)[number];
type Codec = 'crud' | 'fls' | 'flag' | 'vis';

/** For each matrix access type: the field the item column fills, the flags a cell carries, and how cells are coded. */
export const WIDE_SPEC: Record<WideType, { item: string; flags: string[]; codec: Codec }> = {
  object_permissions: { item: 'object', flags: ['create', 'read', 'edit', 'delete', 'view_all', 'modify_all'], codec: 'crud' },
  field_permissions: { item: 'field', flags: ['read', 'edit'], codec: 'fls' },
  system_permissions: { item: 'permission', flags: ['granted'], codec: 'flag' },
  tab_settings: { item: 'tab', flags: ['visibility'], codec: 'vis' },
  setup_access: { item: 'entity_name', flags: ['enabled'], codec: 'flag' },
  record_types: { item: 'record_type', flags: ['visible'], codec: 'flag' },
  assignments: { item: 'permission_set', flags: ['assigned'], codec: 'flag' },
  public_groups: { item: 'group', flags: ['member'], codec: 'flag' },
};

const SUBJECT_HEADER = 'Subject';
const OBJECT_HEADER = 'Object';
const ITEM_HEADER = 'Item';

/** Decodes one matrix cell into long-layout flag cells ("TRUE"/"FALSE"), or keeps the raw text so the check flags it for review. */
function decode(codec: Codec, flags: string[], raw: string): string[] {
  if (codec === 'vis') return [raw.trim() || 'Hidden'];
  if (codec === 'flag') {
    const b = raw.trim() ? parseFlag(raw) : false;
    return [b === null ? raw : b ? 'TRUE' : 'FALSE'];
  }
  const parsed = codec === 'crud' ? parseCrud(raw) : parseFls(raw);
  if (!parsed) return flags.map((_, i) => (i === 0 ? raw : 'FALSE'));
  return flags.map((f) => ((parsed as Record<string, boolean>)[f] ? 'TRUE' : 'FALSE'));
}

/** Turns a matrix tab into long rows (one per item and subject column), keeping the source row number. */
export function pivotWide(sheet: ParsedSheet, cfg: WideSheetConfig, persona?: string | null): { sheet: ParsedSheet; cfg: ValidationSheetConfig } {
  const spec = WIDE_SPEC[cfg.accessType];
  const def = accessTypeDef(cfg.accessType)!;
  const itemIdx = sheet.headers.indexOf(cfg.itemColumn);
  const objIdx = cfg.objectColumn ? sheet.headers.indexOf(cfg.objectColumn) : -1;
  const scoped = filterSubjectsToPersona(cfg.subjectColumns, persona, cfg.subjectType);
  const subjectColumns = scoped.keep;
  const subjectIdx = subjectColumns.map((h) => sheet.headers.indexOf(h));
  const flagHeaders = spec.flags.map((f) => def.fields.find((x) => x.id === f)?.label ?? f);
  const headers = [SUBJECT_HEADER, ...(objIdx >= 0 ? [OBJECT_HEADER] : []), ITEM_HEADER, ...flagHeaders];
  const rows: ParsedSheet['rows'] = [];
  for (const { n, cells } of sheet.rows) {
    const item = (cells[itemIdx] ?? '').trim();
    if (!item) continue;
    const obj = objIdx >= 0 ? (cells[objIdx] ?? '').trim() : null;
    subjectColumns.forEach((subject, i) => {
      const raw = cells[subjectIdx[i]] ?? '';
      rows.push({ n, cells: [subject, ...(obj !== null ? [obj] : []), item, ...decode(spec.codec, spec.flags, raw)] });
    });
  }
  const mapping: Record<string, string> = { subject: SUBJECT_HEADER, [spec.item]: ITEM_HEADER };
  if (objIdx >= 0) mapping.object = OBJECT_HEADER;
  spec.flags.forEach((f, i) => (mapping[f] = flagHeaders[i]));
  return {
    sheet: { name: sheet.name, headers, rows },
    cfg: { sheetName: sheet.name, include: cfg.include, accessType: cfg.accessType, subjectType: cfg.subjectType, mapping },
  };
}

/** Problems that stop a matrix tab from being checked, or an empty list. */
export function wideProblems(cfg: WideSheetConfig, headers: string[]) {
  const problems: string[] = [];
  const def = accessTypeDef(cfg.accessType);
  if (!def) return [`Unknown access type ${cfg.accessType}`];
  if (!headers.includes(cfg.itemColumn)) problems.push(`Column "${cfg.itemColumn}" is not in the sheet`);
  if (cfg.objectColumn && !headers.includes(cfg.objectColumn)) problems.push(`Column "${cfg.objectColumn}" is not in the sheet`);
  for (const h of cfg.subjectColumns) if (!headers.includes(h)) problems.push(`Column "${h}" is not in the sheet`);
  if (cfg.subjectColumns.includes(cfg.itemColumn) || (cfg.objectColumn && cfg.subjectColumns.includes(cfg.objectColumn))) {
    problems.push('The item and object columns cannot also be subject columns');
  }
  if (!def.subjects.includes(cfg.subjectType)) problems.push(`${def.label} cannot be checked for a ${cfg.subjectType.replace('_', ' ')}`);
  if (!cfg.subjectColumns.length) problems.push('Choose at least one subject column');
  return problems;
}

/** Writes org values back in the spelling the column already uses. */
export function cellEncoder(accessType: WideType, columnValues: string[]) {
  const codec = WIDE_SPEC[accessType].codec;
  if (codec === 'crud') {
    const style = detectCrudStyle(columnValues);
    return (flags: Record<string, boolean | null>) => formatCrud(flags, style);
  }
  if (codec === 'fls') {
    const style = detectFlsStyle(columnValues);
    return (flags: Record<string, boolean | null>) => formatFls(flags, style);
  }
  const style = detectFlagStyle(columnValues);
  const main = WIDE_SPEC[accessType].flags[0];
  return (flags: Record<string, boolean | null>) => formatFlag(Boolean(flags[main]), style);
}

/** Whether a matrix cell already says the same as the org, so unchanged cells keep their original text. */
export function wideCellEquals(accessType: WideType, raw: string, flags: Record<string, boolean | null>) {
  const spec = WIDE_SPEC[accessType];
  const decoded = decode(spec.codec, spec.flags, raw);
  return spec.flags.every((f, i) => decoded[i] === (flags[f] ? 'TRUE' : 'FALSE'));
}

/**
 * Suggests a matrix layout: an item column named like Object, Field, or Permission, and subject columns whose
 * cells read as access codes. Returns null when the tab does not look like a matrix.
 */
export function detectWide(sheet: ParsedSheet): Omit<WideSheetConfig, 'sheetName' | 'include' | 'subjectType' | 'layout'> | null {
  const norm = sheet.headers.map(normalizeHeader);
  for (const type of WIDE_ACCESS_TYPES) {
    const spec = WIDE_SPEC[type];
    const def = accessTypeDef(type)!;
    const synonyms = def.fields.find((f) => f.id === spec.item)?.synonyms ?? [];
    const itemIdx = norm.findIndex((h) => synonyms.includes(h));
    if (itemIdx < 0) continue;
    const objIdx = spec.item !== 'object' ? norm.findIndex((h, i) => i !== itemIdx && ['object', 'object api name', 'sobject'].includes(h)) : -1;
    const sample = sheet.rows.slice(0, 200);
    const subjects = sheet.headers.filter((_, i) => {
      if (i === itemIdx || i === objIdx) return false;
      const vals = sample.map((r) => (r.cells[i] ?? '').trim()).filter(Boolean);
      if (!vals.length) return false;
      const ok = vals.filter((v) =>
        spec.codec === 'crud' ? parseCrud(v) : spec.codec === 'fls' ? parseFls(v) : spec.codec === 'flag' ? parseFlag(v) !== null : /default\s*(on|off)|hidden|visible|available/i.test(v),
      );
      return ok.length / vals.length >= 0.8;
    });
    if (subjects.length) {
      return { accessType: type, itemColumn: sheet.headers[itemIdx], ...(objIdx >= 0 ? { objectColumn: sheet.headers[objIdx] } : {}), subjectColumns: subjects };
    }
  }
  return null;
}
