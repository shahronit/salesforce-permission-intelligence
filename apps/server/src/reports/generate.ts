import fs from 'node:fs';
import path from 'node:path';
import archiver from 'archiver';
import ExcelJS from 'exceljs';
import { DATA_DICTIONARY, columnLabel, columnLabels } from '@spi/shared';
import { getDb, nowIso } from '../db/client.js';
import { getRunScope } from '../jobs/scope.js';
import { registerFile, runOutputDir, verifyFile, writeCsv } from './csvSafe.js';
import { countRows, flattenPages, pagedRows } from './rows.js';

const EXCEL_MAX = 1_048_575;
/** Workbooks at or below this many rows are built in memory so every sheet can be a real Excel table. */
const TABLE_MODE_MAX_ROWS = 200_000;
/** In streamed workbooks, sheets at or below this size still get borders and zebra striping. */
const STYLED_SHEET_MAX_ROWS = 100_000;
const WIDTH_SAMPLE_ROWS = 1_000;
const MIN_WIDTH = 10;
const MAX_WIDTH = 60;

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

type SheetSpec = {
  name: string;
  category: string;
  description: string;
  table: string;
  columns: string[];
  /** SQL condition; every `?` is bound to the run id. */
  where: string;
};

type Mode = 'table' | 'stream';

type DataSheet = {
  name: string;
  tableName: string;
  columns: string[];
  labels: string[];
  rowCount: number;
  rows: Iterable<unknown[][]>;
  sample: unknown[][];
};

type RunInfo = {
  org_id: string;
  org_name: string;
  environment_label: string;
  started_at: string;
};

const RUN_WHERE = 'run_id = ?';

function sheets(): SheetSpec[] {
  return [
    {
      name: 'Persona Definitions',
      category: 'personas',
      description: 'Personas defined in the app and how they map to Salesforce users.',
      table: 'personas',
      columns: ['id', 'name', 'description', 'business_role', 'mapping_criteria', 'mapping_status', 'mapping_source', 'last_validated_at'],
      where: '1 = 1',
    },
    {
      name: 'Persona-to-User Mapping',
      category: 'persona_mappings',
      description: 'Users, profiles, or permission sets mapped to each persona for this run.',
      table: 'persona_mappings',
      columns: ['id', 'persona_id', 'subject_type', 'subject_id', 'subject_name', 'status', 'source', 'run_id'],
      where: 'run_id = ? OR run_id IS NULL',
    },
    {
      name: 'Permission Set Inventory',
      category: 'permission_sets',
      description: 'Every permission set and profile-owned permission set with license and assignment count.',
      table: 'sf_permission_sets',
      columns: ['id', 'label', 'api_name', 'description', 'namespace', 'license', 'type', 'is_owned_by_profile', 'assignment_count', 'source_channel', 'extraction_status'],
      where: RUN_WHERE,
    },
    {
      name: 'Permission Set Assignments',
      category: 'user_assignments',
      description: 'Which users hold which permission sets, groups, and profiles.',
      table: 'sf_ps_assignments',
      columns: ['id', 'assignee_id', 'assignee_username', 'permission_set_id', 'permission_set_name', 'permission_set_group_id', 'is_profile', 'source_channel', 'extraction_status'],
      where: RUN_WHERE,
    },
    {
      name: 'Permission Set Group Components',
      category: 'permission_set_groups',
      description: 'Permission sets (including muting sets) contained in each permission set group.',
      table: 'sf_psg_components',
      columns: ['id', 'permission_set_group_id', 'permission_set_id', 'permission_set_name', 'is_muting', 'source_channel', 'extraction_status'],
      where: RUN_WHERE,
    },
    {
      name: 'Object Permissions',
      category: 'object_permissions',
      description: 'Create, Read, Edit, Delete, View All, and Modify All per permission set and object.',
      table: 'perm_object',
      columns: ['permission_set_id', 'permission_set_name', 'sobject_type', 'permissions_create', 'permissions_read', 'permissions_edit', 'permissions_delete', 'permissions_view_all', 'permissions_modify_all', 'source_channel', 'extraction_status'],
      where: RUN_WHERE,
    },
    {
      name: 'Field-Level Security',
      category: 'field_level_security',
      description: 'Field read and edit access per permission set.',
      table: 'perm_field',
      columns: ['permission_set_id', 'permission_set_name', 'sobject_type', 'field', 'permissions_read', 'permissions_edit', 'source_channel', 'extraction_status'],
      where: RUN_WHERE,
    },
    {
      name: 'Record Type Permissions',
      category: 'record_type_permissions',
      description: 'Record type visibility and defaults per profile or permission set.',
      table: 'perm_record_type',
      columns: ['source_kind', 'parent_name', 'sobject_type', 'record_type_label', 'developer_name', 'record_type_id', 'visible', 'is_default', 'source_channel', 'extraction_status'],
      where: RUN_WHERE,
    },
    {
      name: 'System Permissions',
      category: 'system_permissions',
      description: 'System and user permissions granted by each permission set.',
      table: 'perm_system',
      columns: ['permission_set_id', 'permission_set_name', 'permission_name', 'granted', 'source_channel', 'extraction_status'],
      where: RUN_WHERE,
    },
    {
      name: 'Apex and Visualforce Access',
      category: 'apex_class_access',
      description: 'Apex classes, Visualforce pages, and other setup entities enabled per permission set.',
      table: 'perm_setup_entity',
      columns: ['parent_id', 'parent_name', 'setup_entity_type', 'setup_entity_id', 'setup_entity_name', 'source_channel', 'extraction_status'],
      where: RUN_WHERE,
    },
    {
      name: 'Sharing Rules and Configuration',
      category: 'sharing_owd_rules',
      description: 'Organization-wide defaults (internal and external) per object.',
      table: 'sharing_owd',
      columns: ['qualified_api_name', 'label', 'internal_sharing_model', 'external_sharing_model', 'source_channel', 'extraction_status'],
      where: RUN_WHERE,
    },
    {
      name: 'Roles Groups Teams Territories',
      category: 'roles_public_groups',
      description: 'Role hierarchy entries.',
      table: 'sf_roles',
      columns: ['id', 'name', 'developer_name', 'parent_role_id', 'source_channel', 'extraction_status'],
      where: RUN_WHERE,
    },
    {
      name: 'Persona-Level Access Assessment',
      category: 'effective_access',
      description: 'Assessed effective access per persona, with granting source and limitations.',
      table: 'effective_access',
      columns: ['persona_name', 'representative_username', 'resource', 'dimension', 'assessed_result', 'granting_source', 'verification_status', 'limitations', 'variance_note'],
      where: RUN_WHERE,
    },
    {
      name: 'Data Quality and Exceptions',
      category: 'quality',
      description: 'Warnings and errors raised during extraction.',
      table: 'exceptions',
      columns: ['category', 'severity', 'code', 'message', 'detail', 'ts'],
      where: RUN_WHERE,
    },
    {
      name: 'Coverage Matrix',
      category: 'coverage',
      description: 'Per-category retrieval source, record counts, and completeness.',
      table: 'category_coverage',
      columns: ['category', 'intended_scope', 'retrieval_source', 'retrieved_count', 'exported_count', 'status', 'completeness', 'exception_detail'],
      where: RUN_WHERE,
    },
  ];
}

const SCOPE_HEADERS = ['item_type', 'value', 'detail'];
const DICTIONARY_COLUMNS = ['sheet', 'column', 'api_name', 'type', 'description'];

function dictionaryRows(): unknown[][] {
  return DATA_DICTIONARY.map((d) => [d.sheet, columnLabel(d.name), d.name, d.type, d.description]);
}

function specParams(spec: SheetSpec, runId: string): unknown[] {
  return Array.from({ length: (spec.where.match(/\?/g) ?? []).length }, () => runId);
}

function specRows(spec: SheetSpec, runId: string, pageSize?: number) {
  return pagedRows(spec.table, spec.columns, spec.where, specParams(spec, runId), pageSize);
}

export async function generateReports(runId: string, kind: 'xlsx' | 'csv', opts: { tableModeMaxRows?: number } = {}) {
  if (!/^run_[0-9a-f-]{36}$/i.test(runId)) throw new Error('Invalid run id');
  const dir = runOutputDir(runId);
  const run = getDb().prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunInfo;
  const specs = sheets();
  if (kind === 'csv') {
    const csvFiles: string[] = [];
    const scopeFile = path.join(dir, 'scope.csv');
    const scopeInfo = await writeCsv(scopeFile, columnLabels(SCOPE_HEADERS), scopeRows(runId));
    registerFile(runId, 'csv', 'scope.csv', 'scope.csv', scopeInfo.rows, scopeInfo.bytes, scopeInfo.sha256, 'scope');
    csvFiles.push(scopeFile);
    for (const spec of specs) {
      const file = path.join(dir, `${slug(spec.name)}.csv`);
      const info = await writeCsv(file, columnLabels(spec.columns), flattenPages(specRows(spec, runId)));
      registerFile(runId, 'csv', `${slug(spec.name)}.csv`, path.relative(dir, file), info.rows, info.bytes, info.sha256, spec.category);
      csvFiles.push(file);
    }
    const dictFile = path.join(dir, 'data_dictionary.csv');
    const dictInfo = await writeCsv(dictFile, columnLabels(DICTIONARY_COLUMNS), dictionaryRows());
    registerFile(runId, 'csv', 'data_dictionary.csv', 'data_dictionary.csv', dictInfo.rows, dictInfo.bytes, dictInfo.sha256, 'dictionary');
    csvFiles.push(dictFile);
    await zipFiles(runId, dir, `${fileBase(run)}_csv.zip`, csvFiles);
    return;
  }
  await writeWorkbook(runId, dir, run, specs, opts.tableModeMaxRows ?? TABLE_MODE_MAX_ROWS);
}

async function writeWorkbook(runId: string, dir: string, run: RunInfo, specs: SheetSpec[], tableModeMaxRows: number) {
  const file = path.join(dir, `${fileBase(run)}.xlsx`);
  const scope = scopeRows(runId);
  const dictionary = dictionaryRows();
  const plans = specs.map((spec) => ({ spec, rowCount: countRows(spec.table, spec.where, specParams(spec, runId)) }));
  const totalRows = plans.reduce((n, p) => n + p.rowCount, 0);
  const mode: Mode = totalRows + scope.length + dictionary.length <= tableModeMaxRows ? 'table' : 'stream';

  const wb: ExcelJS.Workbook =
    mode === 'table'
      ? new ExcelJS.Workbook()
      : new ExcelJS.stream.xlsx.WorkbookWriter({ filename: file, useStyles: true, useSharedStrings: false });
  wb.creator = 'Salesforce Permission Intelligence Agent';
  wb.created = new Date();

  const contents: Array<{ sheet: string; description: string; rows: number }> = [
    { sheet: 'Scope', description: 'Users, permission sets, and app that limited this extraction.', rows: scope.length },
  ];
  for (const p of plans) {
    const names = partNames(p.spec.name, p.rowCount);
    names.forEach((sheet, i) => {
      const rows = names.length === 1 ? p.rowCount : Math.min(EXCEL_MAX, p.rowCount - i * EXCEL_MAX);
      const description = names.length === 1 ? p.spec.description : `${p.spec.description} (part ${i + 1} of ${names.length})`;
      contents.push({ sheet, description, rows });
    });
  }
  contents.push({ sheet: 'Data Dictionary', description: 'Column definitions, API names, and value types.', rows: dictionary.length });

  writeReadme(wb, mode, runId, run, totalRows, contents);

  await writeDataSheet(wb, mode, {
    name: 'Scope',
    tableName: 'tbl_scope',
    columns: SCOPE_HEADERS,
    labels: columnLabels(SCOPE_HEADERS),
    rowCount: scope.length,
    rows: [scope],
    sample: scope,
  });
  for (const { spec, rowCount } of plans) {
    await writeDataSheet(wb, mode, {
      name: spec.name,
      tableName: `tbl_${slug(spec.name)}`,
      columns: spec.columns,
      labels: columnLabels(spec.columns),
      rowCount,
      rows: specRows(spec, runId),
      sample: specRows(spec, runId, WIDTH_SAMPLE_ROWS).next().value ?? [],
    });
  }
  await writeDataSheet(wb, mode, {
    name: 'Data Dictionary',
    tableName: 'tbl_data_dictionary',
    columns: DICTIONARY_COLUMNS,
    labels: columnLabels(DICTIONARY_COLUMNS),
    rowCount: dictionary.length,
    rows: [dictionary],
    sample: dictionary,
  });

  if (mode === 'table') await wb.xlsx.writeFile(file);
  else await (wb as ExcelJS.stream.xlsx.WorkbookWriter).commit();
  const info = await verifyFile(file, totalRows);
  registerFile(runId, 'xlsx', path.basename(file), path.basename(file), info.rows, info.bytes, info.sha256, 'workbook');
}

function writeReadme(
  wb: ExcelJS.Workbook,
  mode: Mode,
  runId: string,
  run: RunInfo,
  totalRows: number,
  contents: Array<{ sheet: string; description: string; rows: number }>,
) {
  const ws = wb.addWorksheet('Read Me and Extraction Summary', {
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
    ['Environment', run.environment_label],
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
  const names = partNames(sheet.name, sheet.rowCount);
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
      name: sheet.tableName,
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
  if (parts === 1) return [name.slice(0, 31)];
  return Array.from({ length: parts }, (_, i) => {
    const suffix = ` (${i + 1})`;
    return name.slice(0, 31 - suffix.length) + suffix;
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

function slug(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

function fileBase(run: RunInfo) {
  const part = (s: string | null | undefined) => (s ?? '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
  const started = run.started_at ? new Date(run.started_at) : new Date();
  const stamp = (Number.isNaN(started.getTime()) ? new Date() : started).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '_');
  return [part(run.org_name), part(run.environment_label) || 'org', 'permission_inventory', stamp].filter(Boolean).join('_');
}

async function zipFiles(runId: string, dir: string, zipName: string, files: string[]) {
  const zipPath = path.join(dir, zipName);
  await new Promise<void>((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 9 } });
    output.on('close', () => resolve());
    output.on('error', reject);
    archive.on('error', reject);
    archive.pipe(output);
    for (const f of files) archive.file(f, { name: path.basename(f) });
    archive.finalize();
  });
  const info = await verifyFile(zipPath, files.length);
  registerFile(runId, 'zip', zipName, zipName, info.rows, info.bytes, info.sha256, 'zip');
}
