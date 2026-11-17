import { SUBJECT_TYPES, accessTypeDef, subjectsMatchPersona, type MatrixSheetConfig, type ValidationSheetConfig, type WideSheetConfig } from '@spi/shared';
import type { ActualData } from '../validation/check.js';
import type { ParsedSheet } from '../validation/parseUpload.js';
import { detectFlagStyle, formatFlag, sameFlag } from './values.js';
import { WIDE_SPEC, cellEncoder, wideCellEquals } from './wideLayout.js';
import type { BlockOutcome } from './blockLayout.js';
import { uniqueTabTitle, type FillKind, type RawTab, type TabWrite } from './types.js';

export type ResultRow = {
  source_sheet: string | null;
  source_row: number | null;
  subject_type: string | null;
  subject: string | null;
  access_type: string;
  item: string | null;
  result: string;
  explanation: string | null;
  actual_json: string | null;
};

export type SyncMeta = {
  ticketKey: string;
  ticketSummary: string | null;
  movedBy: string | null;
  triggerStatus: string;
  trigger: 'jira' | 'manual';
  transitionedAt: string;
  orgName: string | null;
  environmentLabel: string | null;
  orgId: string | null;
  runName: string | null;
  runId: string;
};

export type UpdatePlan = { writes: TabWrite[]; changed: number; added: number; unchecked: number };

/** The updated tab is an exact copy of the original, so changed cells keep their original row numbers. */
export const ROW_OFFSET = 0;
const LOG_HEADERS = ['Tab', 'Row', 'Subject', 'Item', 'Column', 'Before', 'After', 'Result', 'Note'];
const CHANGE_RESULTS = new Set(['Mismatch', 'Missing in org']);
const UNCHECKED_RESULTS = new Set(['Needs review', 'Not in this run', 'Subject not found']);
const lower = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

export function noteLine(m: SyncMeta) {
  const when = new Date(m.transitionedAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const ticket = m.ticketKey.trim()
    ? ` for Jira ${m.ticketKey}${m.ticketSummary ? ` '${m.ticketSummary}'` : ''}`
    : '';
  const how = m.trigger === 'jira' ? `moved to ${m.triggerStatus} by ${m.movedBy ?? 'unknown'} on ${when}` : `requested manually on ${when}`;
  const org = `${m.orgName ?? 'unknown org'} (${m.environmentLabel ?? 'Unknown'}, org ID ${m.orgId ?? 'unknown'})`;
  return `Security matrix updated from org ${org}${ticket}, ${how}. Run ${m.runName ?? m.runId}.`;
}

const LEGEND =
  'Sky blue: value updated to match the org (changed or added). Unchecked rows are listed here and left as they were on the copy. Read-only audit: nothing was changed in Salesforce.';

function parse(row: ResultRow): ActualData {
  return row.actual_json ? (JSON.parse(row.actual_json) as ActualData) : {};
}

function columnValues(sheet: ParsedSheet, idx: number) {
  return idx < 0 ? [] : sheet.rows.map((r) => r.cells[idx] ?? '');
}

/** Field and record type cells written the way the column already writes them (with or without the object prefix). */
function itemText(fieldId: string, value: string, existing: string[]) {
  if ((fieldId === 'field' || fieldId === 'record_type') && value.includes('.')) {
    const usesDots = existing.some((v) => v.includes('.'));
    return usesDots ? value : value.split('.').slice(1).join('.');
  }
  return value;
}

type Builder = {
  grid: string[][];
  fills: Array<{ r: number; c: number; kind: FillKind }>;
  width: number;
  log: string[][];
  tab: string;
  counts: { changed: number; added: number; unchecked: number };
};

function fillRow(b: Builder, r: number, kind: FillKind) {
  for (let c = 0; c < b.width; c++) b.fills.push({ r, c, kind });
}

function setCell(b: Builder, r: number, c: number, value: string, kind: FillKind) {
  while (b.grid.length <= r) b.grid.push([]);
  b.grid[r][c] = value;
  b.fills.push({ r, c, kind });
}

/** Old saved mappings have no flag; treat that as add extra rows. New links send the flag explicitly. */
function wantMissingRows(cfg: { addMissingRows?: boolean }) {
  return typeof cfg.addMissingRows === 'boolean' ? cfg.addMissingRows : true;
}

function applyLong(b: Builder, sheet: ParsedSheet, cfg: ValidationSheetConfig & { layout?: 'long'; addMissingRows?: boolean }, rows: ResultRow[]) {
  const def = accessTypeDef(cfg.accessType)!;
  const col = (field: string) => (cfg.mapping[field] ? sheet.headers.indexOf(cfg.mapping[field]) : -1);
  const flagFields = def.fields.filter((f) => f.kind === 'flag' && col(f.id) >= 0);
  const styles = Object.fromEntries(flagFields.map((f) => [f.id, detectFlagStyle(columnValues(sheet, col(f.id)))]));
  const visCol = def.id === 'tab_settings' ? col('visibility') : -1;
  const bySourceRow = new Map(sheet.rows.map((r) => [r.n, r.cells]));

  for (const row of rows) {
    const data = parse(row);
    if (row.source_row !== null) {
      const r = ROW_OFFSET + row.source_row - 1;
      const cells = bySourceRow.get(row.source_row) ?? [];
      if (UNCHECKED_RESULTS.has(row.result)) {
        fillRow(b, r, 'unchecked');
        b.counts.unchecked++;
        b.log.push([b.tab, String(row.source_row), row.subject ?? '', row.item ?? '', '', '', '', row.result, row.explanation ?? '']);
        continue;
      }
      if (!CHANGE_RESULTS.has(row.result)) continue;
      if (visCol >= 0) {
        const before = cells[visCol] ?? '';
        const after = data.value || 'Hidden';
        if (lower(before).replace(/[^a-z]/g, '') !== lower(after).replace(/[^a-z]/g, '')) {
          setCell(b, r, visCol, after, 'changed');
          b.counts.changed++;
          b.log.push([b.tab, String(row.source_row), row.subject ?? '', row.item ?? '', cfg.mapping.visibility, before, after, row.result, row.explanation ?? '']);
        }
        continue;
      }
      let wrote = false;
      for (const f of flagFields) {
        const c = col(f.id);
        const before = cells[c] ?? '';
        const v = data.flags?.[f.id];
        if (v === null) {
          b.fills.push({ r, c, kind: 'unchecked' });
          b.counts.unchecked++;
          b.log.push([b.tab, String(row.source_row), row.subject ?? '', row.item ?? '', cfg.mapping[f.id], before, '', 'Needs review', row.explanation ?? 'Users of this subject disagree.']);
          wrote = true;
          continue;
        }
        if (v === undefined) continue;
        const after = formatFlag(v, styles[f.id]);
        if (sameFlag(before, after)) continue;
        setCell(b, r, c, after, 'changed');
        b.counts.changed++;
        wrote = true;
        b.log.push([b.tab, String(row.source_row), row.subject ?? '', row.item ?? '', cfg.mapping[f.id], before, after, row.result, row.explanation ?? '']);
      }
      if (!wrote) {
        // The sheet lists the item with no flag column to flip (an implied "granted"), and the org does not grant it.
        fillRow(b, r, 'changed');
        b.counts.changed++;
        b.log.push([b.tab, String(row.source_row), row.subject ?? '', row.item ?? '', '', 'Listed', 'Not granted in the org', row.result, row.explanation ?? '']);
      }
      continue;
    }

    // Access the org grants that the tab does not list: append a row when asked.
    if (!wantMissingRows(cfg)) continue;
    const r = b.grid.length;
    const out: string[] = [];
    const subjectCol = col('subject');
    if (subjectCol >= 0) out[subjectCol] = row.subject ?? '';
    const typeCol = col('subject_type');
    if (typeCol >= 0) out[typeCol] = SUBJECT_TYPES.find((s) => s.id === row.subject_type)?.label ?? row.subject_type ?? '';
    for (const f of def.fields.filter((x) => x.kind === 'text')) {
      const c = col(f.id);
      const part = data.parts?.[f.id];
      if (c >= 0 && part) out[c] = itemText(f.id, part, columnValues(sheet, c));
    }
    if (visCol >= 0) out[visCol] = data.value ?? '';
    for (const f of flagFields) {
      const v = data.flags?.[f.id];
      if (v !== null && v !== undefined) out[col(f.id)] = formatFlag(v, styles[f.id]);
    }
    const kind: FillKind = row.result === 'Extra in org' ? 'added' : 'unchecked';
    b.grid.push(Array.from({ length: b.width }, (_, i) => out[i] ?? ''));
    fillRow(b, r, kind);
    if (kind === 'added') b.counts.added++;
    else b.counts.unchecked++;
    b.log.push([b.tab, 'Added', row.subject ?? '', row.item ?? '', '', 'Not listed', 'Added from org', row.result, row.explanation ?? '']);
  }
}

/** Subject-as-row matrix: write into the object column of the persona row, never retile the sheet. */
function applyWideTransposed(
  b: Builder,
  sheet: ParsedSheet,
  cfg: WideSheetConfig,
  rows: ResultRow[],
  encode: (header: string, data: ActualData) => string,
) {
  const type = cfg.accessType;
  const itemCol = new Map(cfg.subjectColumns.map((h) => [lower(h), sheet.headers.indexOf(h)]));
  const bySourceRow = new Map(sheet.rows.map((r) => [r.n, r.cells]));
  for (const row of rows) {
    const header = cfg.subjectColumns.find((h) => lower(h) === lower(row.item ?? '')) ?? null;
    const c = header ? itemCol.get(lower(header)) : undefined;
    if (!header || c === undefined || c < 0) continue;
    const data = parse(row);
    if (row.source_row === null) continue;
    const r = ROW_OFFSET + row.source_row - 1;
    const before = bySourceRow.get(row.source_row)?.[c] ?? '';
    if (UNCHECKED_RESULTS.has(row.result) || Object.values(data.flags ?? {}).some((v) => v === null)) {
      b.fills.push({ r, c, kind: 'unchecked' });
      b.counts.unchecked++;
      b.log.push([b.tab, String(row.source_row), row.subject ?? '', row.item ?? '', header, before, '', row.result, row.explanation ?? '']);
      continue;
    }
    if (!CHANGE_RESULTS.has(row.result)) continue;
    const after = encode(header, data);
    const same = type === 'tab_settings' ? lower(before).replace(/[^a-z]/g, '') === lower(after).replace(/[^a-z]/g, '') : wideCellEquals(type, before, data.flags ?? {});
    if (same) continue;
    setCell(b, r, c, after, 'changed');
    b.counts.changed++;
    b.log.push([b.tab, String(row.source_row), row.subject ?? '', row.item ?? '', header, before, after, row.result, row.explanation ?? '']);
  }
}

function applyWide(b: Builder, sheet: ParsedSheet, cfg: WideSheetConfig, rows: ResultRow[]) {
  const type = cfg.accessType;
  const subjectCol = new Map(cfg.subjectColumns.map((h) => [lower(h), sheet.headers.indexOf(h)]));
  const encoders = new Map(cfg.subjectColumns.map((h) => [lower(h), cellEncoder(type, columnValues(sheet, sheet.headers.indexOf(h)))]));
  const itemCol = sheet.headers.indexOf(cfg.itemColumn);
  const objCol = cfg.objectColumn ? sheet.headers.indexOf(cfg.objectColumn) : -1;
  const bySourceRow = new Map(sheet.rows.map((r) => [r.n, r.cells]));
  const appended = new Map<string, number>();
  const headerFor = (subject: string | null) => {
    if (!subject) return null;
    if (subjectCol.has(lower(subject))) return cfg.subjectColumns.find((h) => lower(h) === lower(subject)) ?? subject;
    return cfg.subjectColumns.find((h) => subjectsMatchPersona(h, subject)) ?? null;
  };
  const encode = (header: string, data: ActualData) =>
    type === 'tab_settings' ? data.value || 'Hidden' : encoders.get(lower(header))!(data.flags ?? {});
  if (cfg.subjectsAsRows) {
    applyWideTransposed(b, sheet, cfg, rows, encode);
    return;
  }

  for (const row of rows) {
    const header = headerFor(row.subject);
    const c = header ? subjectCol.get(lower(header)) : undefined;
    if (header == null || c === undefined || c < 0) continue;
    const data = parse(row);
    if (row.source_row !== null) {
      const r = ROW_OFFSET + row.source_row - 1;
      const before = bySourceRow.get(row.source_row)?.[c] ?? '';
      if (UNCHECKED_RESULTS.has(row.result) || Object.values(data.flags ?? {}).some((v) => v === null)) {
        b.fills.push({ r, c, kind: 'unchecked' });
        b.counts.unchecked++;
        b.log.push([b.tab, String(row.source_row), row.subject ?? '', row.item ?? '', sheet.headers[c], before, '', row.result, row.explanation ?? '']);
        continue;
      }
      if (!CHANGE_RESULTS.has(row.result)) continue;
      const after = encode(header, data);
      const same =
        type === 'tab_settings' ? lower(before).replace(/[^a-z]/g, '') === lower(after).replace(/[^a-z]/g, '') : wideCellEquals(type, before, data.flags ?? {});
      if (same) continue;
      setCell(b, r, c, after, 'changed');
      b.counts.changed++;
      b.log.push([b.tab, String(row.source_row), row.subject ?? '', row.item ?? '', sheet.headers[c], before, after, row.result, row.explanation ?? '']);
      continue;
    }
    if (row.result !== 'Extra in org') {
      b.counts.unchecked++;
      b.log.push([b.tab, 'Added', row.subject ?? '', row.item ?? '', sheet.headers[c], '', '', row.result, row.explanation ?? '']);
      continue;
    }
    if (!wantMissingRows(cfg)) continue;
    const itemField = WIDE_SPEC[type].item;
    const full = data.parts?.[itemField] ?? row.item ?? '';
    const obj = data.parts?.object ?? '';
    const key = `${lower(obj)}|${lower(full)}`;
    let r = appended.get(key);
    if (r === undefined) {
      r = b.grid.length;
      appended.set(key, r);
      const cells = Array.from({ length: b.width }, () => '');
      cells[itemCol] = objCol >= 0 ? itemText(itemField, full, columnValues(sheet, itemCol)) : full;
      if (objCol >= 0) cells[objCol] = obj;
      b.grid.push(cells);
      b.fills.push({ r, c: itemCol, kind: 'added' });
      if (objCol >= 0) b.fills.push({ r, c: objCol, kind: 'added' });
    }
    setCell(b, r, c, encode(header, data), 'added');
    b.counts.added++;
    b.log.push([b.tab, 'Added', row.subject ?? '', row.item ?? '', sheet.headers[c], 'Not listed', b.grid[r][c], row.result, row.explanation ?? '']);
  }
}

function applyBlocks(b: Builder, outcome: BlockOutcome) {
  for (const e of outcome.edits) {
    const r = ROW_OFFSET + e.r;
    if (e.value === null) b.fills.push({ r, c: e.c, kind: e.kind });
    else setCell(b, r, e.c, e.value, e.kind);
  }
  for (const row of outcome.appended) {
    const r = b.grid.length;
    b.grid.push(Array.from({ length: Math.max(b.width, row.cells.length) }, (_, i) => row.cells[i] ?? ''));
    row.added.forEach((c) => b.fills.push({ r, c, kind: 'added' }));
  }
  b.log.push(...outcome.log);
  b.counts.changed += outcome.counts.changed;
  b.counts.added += outcome.counts.added;
  b.counts.unchecked += outcome.counts.unchecked;
}

/**
 * Builds the updated tabs: each checked tab as an exact copy of the original (same rows and formatting), with
 * cells that differ from the org updated and highlighted in sky blue. Extra org rows are appended only when
 * the mapping asks for them. A change log tab is added for live Google/SharePoint files, not for uploads
 * (those stay an exact copy of the source file).
 */
export function buildUpdate(input: {
  tabs: Array<{ raw: RawTab; parsed: ParsedSheet; cfg: MatrixSheetConfig }>;
  rows: ResultRow[];
  meta: SyncMeta;
  existingTitles: string[];
  /** Comparisons for object level access matrix tabs, by tab name. */
  blocks?: Map<string, BlockOutcome>;
  inPlace?: boolean;
  includeChangeLog?: boolean;
}): UpdatePlan {
  const titles = [...input.existingTitles];
  const date = new Date(input.meta.transitionedAt).toISOString().slice(0, 10);
  const writes: TabWrite[] = [];
  const log: string[][] = [];
  const totals = { changed: 0, added: 0, unchecked: 0 };
  const inPlace = Boolean(input.inPlace);

  for (const { raw, parsed, cfg } of input.tabs) {
    const title = inPlace
      ? raw.name
      : uniqueTabTitle(input.meta.ticketKey.trim() ? `Updated ${input.meta.ticketKey} ${date}` : `Updated ${date}`, titles);
    titles.push(title);
    const width = Math.max(parsed.headers.length, ...raw.grid.map((r) => r?.length ?? 0), 1);
    const grid = raw.grid.map((r) => Array.from({ length: width }, (_, i) => r?.[i] ?? ''));
    const b: Builder = { grid, fills: [], width, log, tab: raw.name, counts: { changed: 0, added: 0, unchecked: 0 } };
    const rows = input.rows.filter((r) => r.source_sheet === parsed.name);
    if (cfg.layout === 'blocks') {
      const outcome = input.blocks?.get(raw.name);
      if (outcome) applyBlocks(b, outcome);
    } else if (cfg.layout === 'wide') applyWide(b, parsed, cfg, rows);
    else applyLong(b, parsed, cfg, rows);
    writes.push({
      title,
      sourceTab: raw.name,
      rowOffset: ROW_OFFSET,
      sourceRowCount: raw.grid.length,
      grid: b.grid,
      fills: b.fills.filter((f) => f.kind === 'changed' || f.kind === 'added'),
      boldRows: [],
    });
    totals.changed += b.counts.changed;
    totals.added += b.counts.added;
    totals.unchecked += b.counts.unchecked;
  }

  const includeChangeLog = input.includeChangeLog ?? !inPlace;
  if (includeChangeLog) {
    const note = noteLine(input.meta);
    const logTitle = uniqueTabTitle(
      input.meta.ticketKey.trim() ? `Change log ${input.meta.ticketKey}` : `Change log ${date}`,
      titles,
    );
    const summary = `${totals.changed} cell(s) changed, ${totals.added} added from the org, ${totals.unchecked} not checked.`;
    const logGrid = [[note], [summary], LOG_HEADERS, ...(log.length ? log : [['', '', '', '', '', '', '', 'Match', 'The org matches the sheet. Nothing changed.']])];
    writes.push({ title: logTitle, sourceTab: null, rowOffset: 0, sourceRowCount: 0, grid: logGrid, fills: [{ r: 0, c: 0, kind: 'note' }], boldRows: [0, 2] });
  }
  return { writes, ...totals };
}
