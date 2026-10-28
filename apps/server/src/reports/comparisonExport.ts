import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { config } from '../config.js';
import { getDb } from '../db/client.js';
import { COMPARISON_CATEGORY_LABELS } from '../analysis/comparison.js';
import { writeCsv } from './csvSafe.js';

const BRAND = 'FF1F4E78';
const HEADER_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BRAND } };
const HEADER_FONT: Partial<ExcelJS.Font> = { bold: true, color: { argb: 'FFFFFFFF' } };

type Comparison = {
  id: string;
  name: string | null;
  left_label: string | null;
  right_label: string | null;
  production_run_id: string;
  sandbox_run_id: string;
  created_at: string;
};

type DiffRow = {
  category: string;
  resource_api_name: string;
  production_value: string | null;
  sandbox_value: string | null;
  difference_status: string;
  explanation: string;
};

function labels(c: Comparison) {
  return { left: c.left_label ?? 'Production', right: c.right_label ?? 'Sandbox' };
}

function fileStem(c: Comparison) {
  const { left, right } = labels(c);
  const name = (c.name ?? `${left} vs ${right}`).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
  return `${name || 'comparison'}_comparison_${stamp}`;
}

/** Writes the comparison to a file under the data directory and returns its path and download name. */
export async function exportComparison(comparisonId: string, format: 'xlsx' | 'csv') {
  const c = getDb().prepare('SELECT * FROM comparisons WHERE id = ?').get(comparisonId) as Comparison | undefined;
  if (!c) throw Object.assign(new Error('Comparison not found'), { statusCode: 404 });
  const rows = getDb()
    .prepare(
      `SELECT category, resource_api_name, production_value, sandbox_value, difference_status, explanation
       FROM comparison_rows WHERE comparison_id = ? ORDER BY category, difference_status, resource_api_name`,
    )
    .all(comparisonId) as DiffRow[];
  const { left, right } = labels(c);
  const dir = path.join(config.dataDir, 'comparisons', comparisonId);
  fs.mkdirSync(dir, { recursive: true });
  const headers = ['Category', 'Item', `${left} value`, `${right} value`, 'Result', 'Explanation'];
  const cat = (k: string) => COMPARISON_CATEGORY_LABELS[k] ?? k;

  if (format === 'csv') {
    const filename = `${fileStem(c)}.csv`;
    const file = path.join(dir, filename);
    await writeCsv(
      file,
      headers,
      rows.map((r) => [cat(r.category), r.resource_api_name, r.production_value, r.sandbox_value, r.difference_status, r.explanation]),
    );
    return { file, filename };
  }

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Salesforce Permission Intelligence Agent';
  const summary = wb.addWorksheet('Summary', { views: [{ showGridLines: false }] });
  summary.getColumn(1).width = 48;
  summary.getColumn(2).width = 22;
  summary.getColumn(3).width = 22;
  summary.getColumn(4).width = 14;
  summary.getColumn(5).width = 16;
  const title = summary.addRow([c.name ?? `${left} vs ${right}`]);
  title.font = { bold: true, size: 16, color: { argb: BRAND } };
  summary.addRow([`Read-only comparison by API name. ${left} run ${c.production_run_id}; ${right} run ${c.sandbox_run_id}. Generated ${new Date().toISOString()}.`]);
  summary.addRow([]);
  const head = summary.addRow(['Category', `Missing in ${right}`, `Missing in ${left}`, 'Different', 'Not compared']);
  head.eachCell((cell) => {
    cell.fill = HEADER_FILL;
    cell.font = HEADER_FONT;
  });
  const byCat = new Map<string, DiffRow[]>();
  for (const r of rows) byCat.set(r.category, [...(byCat.get(r.category) ?? []), r]);
  for (const [category, list] of byCat) {
    const n = (s: string) => list.filter((r) => r.difference_status === s).length;
    summary.addRow([cat(category), n(`Missing in ${right}`), n(`Missing in ${left}`), n('Different'), n('Not compared')]);
  }
  if (!rows.length) summary.addRow(['No differences found in the compared categories.']);

  const used = new Set(['summary']);
  for (const [category, list] of byCat) {
    let name = cat(category).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31).trim();
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${name.slice(0, 27)} (${i})`;
    used.add(name.toLowerCase());
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = [
      { width: 70 },
      { width: 34 },
      { width: 34 },
      { width: 22 },
      { width: 70 },
    ];
    ws.addTable({
      name: `tbl_${category}`,
      ref: 'A1',
      headerRow: true,
      style: { theme: 'TableStyleMedium2', showRowStripes: true },
      columns: headers.slice(1).map((h) => ({ name: h, filterButton: true })),
      rows: list.map((r) => [r.resource_api_name, r.production_value ?? '', r.sandbox_value ?? '', r.difference_status, r.explanation]),
    });
    ws.getRow(1).eachCell((cell) => {
      cell.fill = HEADER_FILL;
      cell.font = HEADER_FONT;
    });
  }
  const filename = `${fileStem(c)}.xlsx`;
  const file = path.join(dir, filename);
  await wb.xlsx.writeFile(file);
  return { file, filename };
}
