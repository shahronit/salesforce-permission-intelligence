import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { ACCESS_TYPES, VALIDATION_RESULTS, accessTypeDef } from '@spi/shared';
import { getDb } from '../db/client.js';
import { writeCsv } from '../reports/csvSafe.js';
import { summarize, validationDir } from './check.js';

const BRAND = 'FF1F4E78';
const HEADER_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BRAND } };
const HEADER_FONT: Partial<ExcelJS.Font> = { bold: true, color: { argb: 'FFFFFFFF' } };
const FORMULA_PREFIX = /^[=+\-@\t\r]/;

type Validation = { id: string; run_id: string; name: string | null; source_filename: string; checked_at: string | null };
type ResultRow = {
  source_sheet: string | null;
  source_row: number | null;
  subject_type: string | null;
  subject: string | null;
  access_type: string;
  item: string | null;
  expected: string | null;
  actual: string | null;
  result: string;
  explanation: string | null;
};

const HEADERS = ['Sheet', 'Row', 'Subject Type', 'Subject', 'Item', 'Expected (sheet)', 'Org value', 'Result', 'Explanation'];

/** Excel does not evaluate plain strings, but a leading quote keeps formula-like text inert if re-saved as CSV. */
const safe = (v: string | null) => (v && FORMULA_PREFIX.test(v) ? `'${v}` : (v ?? ''));

function stem(v: Validation, run: { name: string | null } | undefined) {
  const base = (v.name || run?.name || 'validation').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
  return `${base || 'validation'}_sheet_validation_${stamp}`;
}

function uniqueIn(dir: string, filename: string) {
  const ext = path.extname(filename);
  const s = filename.slice(0, -ext.length);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? filename : `${s}_${n}${ext}`;
    if (!fs.existsSync(path.join(dir, candidate))) return candidate;
  }
}

export async function exportValidation(validationId: string, format: 'xlsx' | 'csv') {
  const db = getDb();
  const v = db.prepare('SELECT * FROM validations WHERE id = ?').get(validationId) as Validation | undefined;
  if (!v) throw Object.assign(new Error('Validation not found'), { statusCode: 404 });
  const run = db.prepare('SELECT name FROM runs WHERE id = ?').get(v.run_id) as { name: string | null } | undefined;
  const rows = db
    .prepare(
      `SELECT source_sheet, source_row, subject_type, subject, access_type, item, expected, actual, result, explanation
       FROM validation_rows WHERE validation_id = ? ORDER BY seq`,
    )
    .all(validationId) as ResultRow[];
  if (!rows.length) throw Object.assign(new Error('Run the check before downloading results.'), { statusCode: 400 });
  const dir = path.join(validationDir(validationId), 'exports');
  fs.mkdirSync(dir, { recursive: true });
  const label = (id: string) => accessTypeDef(id)?.label ?? id;
  const line = (r: ResultRow) => [r.source_sheet, r.source_row ?? '', r.subject_type, r.subject, r.item, r.expected, r.actual, r.result, r.explanation];

  if (format === 'csv') {
    const filename = uniqueIn(dir, `${stem(v, run)}.csv`);
    const file = path.join(dir, filename);
    await writeCsv(file, ['Access Type', ...HEADERS], rows.map((r) => [label(r.access_type), ...line(r)]));
    return { file, filename };
  }

  const summary = summarize(validationId);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Salesforce Permission Intelligence Agent';
  const ws = wb.addWorksheet('Summary', { views: [{ showGridLines: false }] });
  ws.getColumn(1).width = 52;
  for (let i = 2; i <= VALIDATION_RESULTS.length + 2; i++) ws.getColumn(i).width = 16;
  ws.addRow([v.name || 'Sheet validation']).font = { bold: true, size: 16, color: { argb: BRAND } };
  ws.addRow([`Run: ${run?.name ?? v.run_id} (${v.run_id})`]);
  ws.addRow([`Uploaded file: ${safe(v.source_filename)}. Checked ${v.checked_at ?? ''}. Read-only: nothing was changed in Salesforce.`]);
  ws.addRow([]);
  const head = ws.addRow(['Access type', ...VALIDATION_RESULTS, 'Total']);
  head.eachCell((c) => {
    c.fill = HEADER_FILL;
    c.font = HEADER_FONT;
  });
  for (const t of summary.byAccessType) {
    const counts = VALIDATION_RESULTS.map((r) => t.counts[r] ?? 0);
    ws.addRow([t.label, ...counts, counts.reduce((a, b) => a + b, 0)]);
  }
  ws.addRow(['All', ...VALIDATION_RESULTS.map((r) => summary.byResult[r] ?? 0), summary.total]).font = { bold: true };

  const byType = new Map<string, ResultRow[]>();
  for (const r of rows) byType.set(r.access_type, [...(byType.get(r.access_type) ?? []), r]);
  for (const def of ACCESS_TYPES) {
    const list = byType.get(def.id);
    if (!list) continue;
    const sheet = wb.addWorksheet(def.label.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31).trim(), { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = [18, 8, 14, 32, 44, 26, 26, 18, 80].map((width) => ({ width }));
    sheet.addTable({
      name: `tbl_${def.id}`,
      ref: 'A1',
      headerRow: true,
      style: { theme: 'TableStyleMedium2', showRowStripes: true },
      columns: HEADERS.map((name) => ({ name, filterButton: true })),
      rows: list.map((r) => line(r).map((c) => (typeof c === 'string' ? safe(c) : (c ?? '')))),
    });
    sheet.getRow(1).eachCell((c) => {
      c.fill = HEADER_FILL;
      c.font = HEADER_FONT;
    });
  }
  const filename = uniqueIn(dir, `${stem(v, run)}.xlsx`);
  const file = path.join(dir, filename);
  await wb.xlsx.writeFile(file);
  return { file, filename };
}
