import fs from 'node:fs';
import path from 'node:path';
import archiver from 'archiver';
import ExcelJS from 'exceljs';
import { DATA_DICTIONARY, columnLabel, columnLabels } from '@spi/shared';
import { getDb, newId, nowIso } from '../db/client.js';
import { getRunScope } from '../jobs/scope.js';
import { registerFile, runOutputDir, uniqueFilename, verifyFile, writeCsv } from './csvSafe.js';
import { flattenPages, pagedRows } from './rows.js';
import { selectSpecs, sheetSpecs, slug, specParams, specRowCount, type SheetSelection, type SheetSpec } from './sheets.js';

const EXCEL_MAX = 1_048_575;
/** Workbooks at or below this many rows are built in memory so every sheet can be a real Excel table. */
const TABLE_MODE_MAX_ROWS = 200_000;
/** In streamed workbooks, sheets at or below this size still get borders and zebra striping. */
const STYLED_SHEET_MAX_ROWS = 100_000;
const WIDTH_SAMPLE_ROWS = 1_000;
const MIN_WIDTH = 10;
const MAX_WIDTH = 60;
const SHEET_NAME_MAX = 31;

const WRAP_COLUMNS = new Set([
  'description',
  'message',
  'detail',
  'limitations',
  'variance_note',
  'mapping_criteria',
  'exception_detail',
  'intended_scope',
  'value',
]);

const BRAND = 'FF1F4E78';
const HEADER_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BRAND } };
const HEADER_FONT: Partial<ExcelJS.Font> = { bold: true, color: { argb: 'FFFFFFFF' } };
const STRIPE_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F6FC' } };
const KEY_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
const THIN: Partial<ExcelJS.Border> = { style: 'thin', color: { argb: 'FFC9D3E0' } };
const BORDER: Partial<ExcelJS.Borders> = { top: THIN, left: THIN, bottom: THIN, right: THIN };

type Mode = 'table' | 'stream';

type DataSheet = {
  /** Worksheet names; more than one when the data exceeds Excel's row limit. */
  names: string[];
  columns: string[];
  labels: string[];
  rowCount: number;
  rows: Iterable<unknown[][]>;
  sample: unknown[][];
};

type RunInfo = {
  name: string | null;
  org_id: string;
  org_name: string;
  environment_label: string;
  environment_alias: string | null;
  started_at: string;
};

type Plan = { spec: SheetSpec; rowCount: number };

type Extras = { includeScope: boolean; includeDictionary: boolean };

export type ExportRequest = Extras & {
  format: 'xlsx' | 'csv' | 'zip';
  sheets: SheetSelection[];
};

const README_SHEET = 'Read Me and Extraction Summary';
const SCOPE_SHEET = 'Scope';
const DICTIONARY_SHEET = 'Data Dictionary';
const SCOPE_HEADERS = ['item_type', 'value', 'detail'];
const DICTIONARY_COLUMNS = ['sheet', 'column', 'api_name', 'type', 'description'];

function dictionaryRows(): unknown[][] {
  return DATA_DICTIONARY.map((d) => [d.sheet, columnLabel(d.name), d.name, d.type, d.description]);
}

function specRows(spec: SheetSpec, runId: string, pageSize?: number) {
  return pagedRows(spec.table, spec.columns, spec.where, specParams(spec, runId), pageSize, spec.rowKey);
}

function assertRunId(runId: string) {
  if (!/^run_[0-9a-f-]{36}$/i.test(runId)) throw new Error('Invalid run id');
}

function loadRun(runId: string): RunInfo | undefined {
  return getDb()
    .prepare(
      `SELECT r.name, r.org_id, r.org_name, r.environment_label, r.started_at, e.alias AS environment_alias
       FROM runs r LEFT JOIN environments e ON e.id = r.environment_id WHERE r.id = ?`,
    )
    .get(runId) as RunInfo | undefined;
}

/** Splits specs into sheets that have rows and sheets left out because this run has no rows for them. */
function planSheets(runId: string, specs: SheetSpec[]) {
  const plans: Plan[] = [];
  const omitted: SheetSpec[] = [];
  for (const spec of specs) {
    const rowCount = specRowCount(spec, runId);
    if (rowCount > 0) plans.push({ spec, rowCount });
    else omitted.push(spec);
  }
  return { plans, omitted };
}

export async function generateReports(runId: string, kind: 'xlsx' | 'csv', opts: { tableModeMaxRows?: number } = {}) {
  assertRunId(runId);
  const dir = runOutputDir(runId);
  const run = loadRun(runId);
  if (!run) throw new Error('Run not found');
  const { plans, omitted } = planSheets(runId, sheetSpecs());
  const base = fileBase(run);
  const extras = { includeScope: true, includeDictionary: true };
  if (kind === 'csv') {
    const taken = new Set<string>();
    const files = await writeCsvSet(runId, dir, plans, extras, taken, true);
    const zipName = uniqueFilename(runId, dir, `${base}_csv.zip`, taken);
    const info = await zipInto(path.join(dir, zipName), files);
    registerFile(runId, 'zip', zipName, zipName, files.length, info.bytes, info.sha256, 'zip', false);
    return;
  }
  const filename = uniqueFilename(runId, dir, `${base}.xlsx`);
  const totalRows = await writeWorkbook(runId, path.join(dir, filename), run, plans, omitted, extras, opts.tableModeMaxRows ?? TABLE_MODE_MAX_ROWS);
  const info = await verifyFile(path.join(dir, filename), totalRows);
  registerFile(runId, 'xlsx', filename, filename, info.rows, info.bytes, info.sha256, 'workbook');
}

/**
 * Builds an on-demand export with only the selected sheets and columns. Sheets with no rows are left out.
 * One sheet as CSV gives a single CSV file; several give a ZIP of CSV files.
 */
export async function generateCustomExport(runId: string, req: ExportRequest, opts: { tableModeMaxRows?: number } = {}) {
  assertRunId(runId);
  const run = loadRun(runId);
  if (!run) throw Object.assign(new Error('Run not found'), { statusCode: 404 });
  const { plans, omitted } = planSheets(runId, selectSpecs(req.sheets));
  if (!plans.length) {
    throw Object.assign(new Error('None of the selected sheets have rows in this run, so there is nothing to download.'), { statusCode: 400 });
  }
  const dir = path.join(runOutputDir(runId), 'exports');
  fs.mkdirSync(dir, { recursive: true });
  const base = `${fileBase(run, new Date())}_selected`;
  const omittedNames = omitted.map((s) => s.name);

  if (req.format === 'xlsx') {
    const filename = uniqueFilename(runId, dir, `${base}.xlsx`);
    const file = path.join(dir, filename);
    const totalRows = await writeWorkbook(runId, file, run, plans, omitted, req, opts.tableModeMaxRows ?? TABLE_MODE_MAX_ROWS);
    const info = await verifyFile(file, totalRows);
    const fileId = registerFile(runId, 'xlsx', filename, `exports/${filename}`, info.rows, info.bytes, info.sha256, 'custom_export', false);
    return { fileId, filename, sheets: plans.length, rows: totalRows, omitted: omittedNames };
  }

  if (req.format === 'csv' && plans.length === 1 && !req.includeScope && !req.includeDictionary) {
    const { spec } = plans[0];
    const filename = uniqueFilename(runId, dir, `${base}_${slug(spec.name)}.csv`);
    const info = await writeCsv(path.join(dir, filename), columnLabels(spec.columns), flattenPages(specRows(spec, runId)));
    const fileId = registerFile(runId, 'csv', filename, `exports/${filename}`, info.rows, info.bytes, info.sha256, 'custom_export', false);
    return { fileId, filename, sheets: 1, rows: info.rows, omitted: omittedNames };
  }

  const tmp = path.join(dir, `tmp_${newId()}`);
  try {
    const files = await writeCsvSet(runId, tmp, plans, req, new Set(), false);
    const filename = uniqueFilename(runId, dir, `${base}_csv.zip`);
    const info = await zipInto(path.join(dir, filename), files);
    const rows = plans.reduce((n, p) => n + p.rowCount, 0);
    const fileId = registerFile(runId, 'zip', filename, `exports/${filename}`, files.length, info.bytes, info.sha256, 'custom_export', false);
    return { fileId, filename, sheets: plans.length, rows, omitted: omittedNames };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

type CsvEntry = { path: string; name: string };

async function writeCsvSet(runId: string, dir: string, plans: Plan[], extras: Extras, taken: Set<string>, register: boolean) {
  fs.mkdirSync(dir, { recursive: true });
  const out: CsvEntry[] = [];
  const write = async (name: string, headers: string[], rows: Iterable<unknown[]>, category: string) => {
    const filename = register ? uniqueFilename(runId, dir, name, taken) : uniqueLocal(name, taken);
    const file = path.join(dir, filename);
    const info = await writeCsv(file, headers, rows);
    if (register) registerFile(runId, 'csv', filename, filename, info.rows, info.bytes, info.sha256, category);
    out.push({ path: file, name: filename });
  };
  if (extras.includeScope) await write('scope.csv', columnLabels(SCOPE_HEADERS), scopeRows(runId), 'scope');
  for (const { spec } of plans) {
    await write(`${slug(spec.name)}.csv`, columnLabels(spec.columns), flattenPages(specRows(spec, runId)), spec.category);
  }
  if (extras.includeDictionary) await write('data_dictionary.csv', columnLabels(DICTIONARY_COLUMNS), dictionaryRows(), 'dictionary');
  return out;
}

function uniqueLocal(name: string, taken: Set<string>) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${stem}_${n}${ext}`;
    if (!taken.has(candidate.toLowerCase())) {
      taken.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

/** Excel sheet names are unique case-insensitively and at most 31 characters. */
function allocateSheetNames(plans: Plan[], reserved: string[]) {
  const used = new Set(reserved.map((n) => n.toLowerCase()));
  const take = (name: string) => {
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? '' : ` (${n})`;
      const candidate = name.slice(0, SHEET_NAME_MAX - suffix.length) + suffix;
      if (!used.has(candidate.toLowerCase())) {
        used.add(candidate.toLowerCase());
        return candidate;
      }
    }
  };
  return plans.map((p) => partNames(p.spec.name, p.rowCount).map(take));
}

async function writeWorkbook(
  runId: string,
  file: string,
  run: RunInfo,
  plans: Plan[],
  omitted: SheetSpec[],
  extras: Extras,
  tableModeMaxRows: number,
) {
  const scope = extras.includeScope ? scopeRows(runId) : [];
  const dictionary = extras.includeDictionary ? dictionaryRows() : [];
  const totalRows = plans.reduce((n, p) => n + p.rowCount, 0);
  const mode: Mode = totalRows + scope.length + dictionary.length <= tableModeMaxRows ? 'table' : 'stream';
  const sheetNames = allocateSheetNames(plans, [README_SHEET, SCOPE_SHEET, DICTIONARY_SHEET]);

  const wb: ExcelJS.Workbook =
    mode === 'table'
      ? new ExcelJS.Workbook()
      : new ExcelJS.stream.xlsx.WorkbookWriter({ filename: file, useStyles: true, useSharedStrings: false });
  wb.creator = 'Salesforce Permission Intelligence Agent';
  wb.created = new Date();

  const contents: Array<{ sheet: string; description: string; rows: number }> = [];
  if (extras.includeScope) {
    contents.push({ sheet: SCOPE_SHEET, description: 'Users, permission sets, and app that limited this extraction.', rows: scope.length });
  }
  plans.forEach((p, idx) => {
    const names = sheetNames[idx];
    names.forEach((sheet, i) => {
      const rows = names.length === 1 ? p.rowCount : Math.min(EXCEL_MAX, p.rowCount - i * EXCEL_MAX);
      const description = names.length === 1 ? p.spec.description : `${p.spec.description} (part ${i + 1} of ${names.length})`;
      contents.push({ sheet, description, rows });
    });
  });
  if (extras.includeDictionary) {
    contents.push({ sheet: DICTIONARY_SHEET, description: 'Column definitions, API names, and value types.', rows: dictionary.length });
  }

  writeReadme(wb, mode, runId, run, totalRows, contents, omitted);

  if (extras.includeScope) {
    await writeDataSheet(wb, mode, {
      names: [SCOPE_SHEET],
      columns: SCOPE_HEADERS,
      labels: columnLabels(SCOPE_HEADERS),
      rowCount: scope.length,
      rows: [scope],
      sample: scope,
    });
  }
  for (const [idx, { spec, rowCount }] of plans.entries()) {
    await writeDataSheet(wb, mode, {
      names: sheetNames[idx],
      columns: spec.columns,
      labels: columnLabels(spec.columns),
      rowCount,
      rows: specRows(spec, runId),
      sample: specRows(spec, runId, WIDTH_SAMPLE_ROWS).next().value ?? [],
    });
  }
  if (extras.includeDictionary) {
    await writeDataSheet(wb, mode, {
      names: [DICTIONARY_SHEET],
      columns: DICTIONARY_COLUMNS,
      labels: columnLabels(DICTIONARY_COLUMNS),
      rowCount: dictionary.length,
      rows: [dictionary],
      sample: dictionary,
    });
  }

  if (mode === 'table') await wb.xlsx.writeFile(file);
  else await (wb as ExcelJS.stream.xlsx.WorkbookWriter).commit();
  return totalRows;
}

function writeReadme(
  wb: ExcelJS.Workbook,
  mode: Mode,
  runId: string,
  run: RunInfo,
  totalRows: number,
  contents: Array<{ sheet: string; description: string; rows: number }>,
  omitted: SheetSpec[],
) {
  const ws = wb.addWorksheet(README_SHEET, {
    views: [{ showGridLines: false }],
    properties: { tabColor: { argb: BRAND } },
  });
  ws.getColumn(1).width = 34;
  ws.getColumn(2).width = 90;
  ws.getColumn(3).width = 14;
  const add = (values: unknown[]) => ws.addRow(values);

  const title = add(['Salesforce Permission Inventory']);
  title.font = { bold: true, size: 18, color: { argb: BRAND } };
  title.height = 28;
  title.commit();
  const subtitle = add(['Read-only configured-permission audit generated by the Salesforce Permission Intelligence Agent.']);
  subtitle.font = { italic: true, color: { argb: 'FF64748B' } };
  subtitle.commit();
  add([]).commit();

  sectionHeader(add(['Extraction Summary', 'Value']));
  const summary: Array<[string, unknown]> = [
    ['Run Name', run.name ?? ''],
    ['Environment', run.environment_alias ? `${run.environment_alias} (${run.environment_label})` : run.environment_label],
    ['Organization', run.org_name],
    ['Organization ID', run.org_id],
    ['Extraction Run ID', runId],
    ['Extraction Started', run.started_at],
    ['Report Generated At', nowIso()],
    ['Scope', getRunScope(runId)?.label ?? 'Full org inventory'],
    ['Total Data Rows', totalRows],
    ['Workbook Layout', mode === 'table' ? 'Excel tables (sort and filter from each header)' : 'Filtered ranges (large dataset, streamed)'],
  ];
  for (const [k, v] of summary) {
    const row = add([k, v ?? '']);
    keyValueRow(row);
    if (typeof v === 'number') row.getCell(2).numFmt = '#,##0';
    row.getCell(2).alignment = { horizontal: 'left', vertical: 'top', wrapText: true };
    row.commit();
  }
  add([]).commit();

  sectionHeader(add(['Sheet', 'Description', 'Rows']));
  for (const c of contents) {
    const row = add([
      { formula: `HYPERLINK("#'${c.sheet.replace(/'/g, "''")}'!A1","${c.sheet.replace(/"/g, '""')}")`, result: c.sheet },
      c.description,
      c.rows,
    ]);
    row.border = BORDER;
    row.getCell(1).font = { color: { argb: 'FF1D4ED8' }, underline: true };
    row.getCell(2).alignment = { vertical: 'top', wrapText: true };
    row.getCell(3).numFmt = '#,##0';
    row.commit();
  }
  add([]).commit();

  if (omitted.length) {
    sectionHeader(add(['Not Included (no rows in this run)', 'Why']));
    for (const s of omitted) {
      const row = add([
        s.name,
        'No rows were exported for this sheet. Check the Coverage Matrix: the category may not have been selected, may be outside the scope, or may have failed. No rows does not mean no access.',
      ]);
      keyValueRow(row);
      row.commit();
    }
    add([]).commit();
  }

  sectionHeader(add(['Value', 'Meaning']));
  const legend: Array<[string, string]> = [
    ['TRUE', 'Granted or enabled, as returned by Salesforce.'],
    ['FALSE', 'Not granted or not enabled.'],
    ['NOT_RETRIEVED', 'Not retrieved in this run (category not selected or outside the extraction scope).'],
    ['INACCESSIBLE', 'The connected user could not read this metadata.'],
    ['NOT_APPLICABLE', 'Does not apply to this record.'],
    ['UNKNOWN', 'Salesforce did not return a definitive value.'],
  ];
  for (const pair of legend) {
    const row = add(pair);
    keyValueRow(row);
    row.commit();
  }
  add([]).commit();

  const note = add(['Important', 'This workbook is a configured-permission inventory. Effective access is assessed separately and may be Partially Assessed.']);
  note.getCell(1).font = { bold: true, color: { argb: 'FFB45309' } };
  note.getCell(2).alignment = { wrapText: true, vertical: 'top' };
  note.commit();
  if (mode === 'stream') ws.commit();
}

async function writeDataSheet(wb: ExcelJS.Workbook, mode: Mode, sheet: DataSheet) {
  const names = sheet.names;
  const widths = columnWidths(sheet.labels, sheet.sample);
  const open = (name: string) => {
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', xSplit: 0, ySplit: 1 }] });
    sheet.columns.forEach((c, i) => {
      const col = ws.getColumn(i + 1);
      col.width = widths[i];
      col.alignment = WRAP_COLUMNS.has(c) ? { vertical: 'top', wrapText: true } : { vertical: 'top' };
    });
    return ws;
  };
  const finish = (ws: ExcelJS.Worksheet) => {
    if (mode === 'stream') ws.commit();
  };
  const openWithHeader = (name: string) => {
    const ws = open(name);
    const header = ws.addRow(sheet.labels);
    styleHeader(header);
    header.commit();
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.labels.length } };
    return ws;
  };

  if (sheet.rowCount === 0) {
    const ws = openWithHeader(names[0]);
    const note = ws.addRow(['No records were exported to this sheet for this run.']);
    note.font = { italic: true, color: { argb: 'FF64748B' } };
    note.commit();
    finish(ws);
    return;
  }

  if (mode === 'table') {
    const ws = open(names[0]);
    const rows: unknown[][] = [];
    for (const page of sheet.rows) for (const r of page) rows.push(r);
    ws.addTable({
      name: `tbl_${slug(names[0])}`,
      ref: 'A1',
      headerRow: true,
      totalsRow: false,
      style: { theme: 'TableStyleMedium2', showRowStripes: true },
      columns: sheet.labels.map((name) => ({ name, filterButton: true })),
      rows,
    });
    styleHeader(ws.getRow(1));
    return;
  }

  const styled = sheet.rowCount <= STYLED_SHEET_MAX_ROWS;
  let part = 0;
  let ws = openWithHeader(names[0]);
  let inPart = 0;
  for (const page of sheet.rows) {
    for (const r of page) {
      if (inPart === EXCEL_MAX) {
        finish(ws);
        ws = openWithHeader(names[++part]);
        inPart = 0;
      }
      const row = ws.addRow(r);
      if (styled) {
        row.border = BORDER;
        if (inPart % 2 === 1) row.fill = STRIPE_FILL;
      }
      row.commit();
      inPart++;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  finish(ws);
}

function styleHeader(row: ExcelJS.Row) {
  row.height = 20;
  row.eachCell((cell) => {
    cell.fill = HEADER_FILL;
    cell.font = HEADER_FONT;
    cell.border = BORDER;
    cell.alignment = { vertical: 'middle' };
  });
}

function sectionHeader(row: ExcelJS.Row) {
  styleHeader(row);
  row.commit();
}

function keyValueRow(row: ExcelJS.Row) {
  row.border = BORDER;
  row.getCell(1).font = { bold: true };
  row.getCell(1).fill = KEY_FILL;
  row.getCell(1).alignment = { vertical: 'top' };
  row.getCell(2).alignment = { vertical: 'top', wrapText: true };
}

function columnWidths(labels: string[], sample: unknown[][]): number[] {
  return labels.map((label, i) => {
    let w = label.length + 4;
    for (const r of sample) {
      const v = r[i];
      if (v == null) continue;
      const longest = String(v)
        .split(/\r?\n/)
        .reduce((m, line) => Math.max(m, line.length), 0);
      w = Math.max(w, longest + 2);
      if (w >= MAX_WIDTH) break;
    }
    return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, w));
  });
}

function partNames(name: string, rowCount: number): string[] {
  const parts = Math.max(1, Math.ceil(rowCount / EXCEL_MAX));
  if (parts === 1) return [name.slice(0, SHEET_NAME_MAX)];
  return Array.from({ length: parts }, (_, i) => {
    const suffix = ` (${i + 1})`;
    return name.slice(0, SHEET_NAME_MAX - suffix.length) + suffix;
  });
}

export function scopeRows(runId: string): unknown[][] {
  const s = getRunScope(runId);
  if (!s) return [['scope', 'Full org inventory', 'No user, permission set, or app filter was applied.']];
  const rows: unknown[][] = [['scope', s.label, s.sameOrg ? 'IDs verified in this org' : 'Matched by API name from a different lookup org']];
  for (const u of s.users) rows.push(['user', u.username, `${u.name} (${u.id})`]);
  if (!s.psIds) rows.push(['permission_set', 'All', 'No permission set filter']);
  for (const p of s.permissionSets) rows.push(['permission_set', p.name, `${p.type ?? ''} ${p.id}`.trim()]);
  if (s.app) {
    rows.push(['app', s.app.label, `${s.app.developerName} (${s.app.definitionId}); TabSet ${s.app.applicationId ?? 'not resolved'}`]);
    for (const o of s.objects ?? []) rows.push(['object', o, 'On an app tab']);
    for (const t of s.tabNames ?? []) rows.push(['tab', t, '']);
    for (const t of s.unmappedTabs) rows.push(['unmapped_tab', t, 'Not Applicable: tab is not tied to an object']);
  } else {
    rows.push(['app', 'None', 'No app filter']);
  }
  for (const n of s.notes) rows.push(['note', n, '']);
  return rows;
}

/** `<run name>_<environment>_permission_inventory_<yyyymmdd_hhmmss>`, safe on every OS. */
function fileBase(run: RunInfo, at?: Date) {
  const part = (s: string | null | undefined, max = 40) =>
    (s ?? '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, max).replace(/_$/, '');
  const started = at ?? (run.started_at ? new Date(run.started_at) : new Date());
  const stamp = (Number.isNaN(started.getTime()) ? new Date() : started)
    .toISOString()
    .slice(0, 19)
    .replace(/[-:]/g, '')
    .replace('T', '_');
  const name = part(run.name, 60) || part(run.org_name);
  const env = part(run.environment_alias) || part(run.environment_label) || 'org';
  return [name, env, 'permission_inventory', stamp].filter(Boolean).join('_');
}

async function zipInto(zipPath: string, files: CsvEntry[]) {
  await new Promise<void>((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 9 } });
    output.on('close', () => resolve());
    output.on('error', reject);
    archive.on('error', reject);
    archive.pipe(output);
    for (const f of files) archive.file(f.path, { name: f.name });
    void archive.finalize();
  });
  return verifyFile(zipPath, files.length);
}
