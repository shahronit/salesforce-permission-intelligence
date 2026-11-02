import path from 'node:path';
import ExcelJS from 'exceljs';
import { parse } from 'csv-parse/sync';

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_UPLOAD_ROWS = 200_000;

export type ParsedSheet = {
  name: string;
  headers: string[];
  /** Data rows as header-aligned strings, with the 1-based row number in the source sheet. */
  rows: Array<{ n: number; cells: string[] }>;
};

function fail(message: string, statusCode = 400): never {
  throw Object.assign(new Error(message), { statusCode });
}

function clean(v: unknown) {
  return String(v ?? '').replace(/\u0000/g, '').trim();
}

/** Turns raw rows into a sheet: the first non-empty row is the header, blank rows are dropped. */
function toSheet(name: string, raw: Array<{ n: number; cells: string[] }>): ParsedSheet | null {
  const start = raw.findIndex((r) => r.cells.some(Boolean));
  if (start < 0) return null;
  const headerCells = raw[start].cells;
  let width = headerCells.length;
  while (width > 0 && !headerCells[width - 1]) width--;
  const seen = new Map<string, number>();
  const headers = headerCells.slice(0, width).map((h, i) => {
    const base = h || `Column ${i + 1}`;
    const count = (seen.get(base.toLowerCase()) ?? 0) + 1;
    seen.set(base.toLowerCase(), count);
    return count > 1 ? `${base} (${count})` : base;
  });
  const rows = raw
    .slice(start + 1)
    .map((r) => ({ n: r.n, cells: headers.map((_, i) => r.cells[i] ?? '') }))
    .filter((r) => r.cells.some(Boolean));
  return { name, headers, rows };
}

/** Builds a sheet from every row of a tab (row 1 first), as read from Google Sheets or a workbook. */
export function sheetFromGrid(name: string, grid: string[][]): ParsedSheet | null {
  return toSheet(
    name,
    grid.map((cells, i) => ({ n: i + 1, cells: cells.map(clean) })),
  );
}

function csvRecords(buf: Buffer): string[][] {
  const text = buf.toString('utf8');
  const firstLine = text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? '';
  const delimiter = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  let records: string[][];
  try {
    records = parse(text, { bom: true, delimiter, relax_column_count: true, relax_quotes: true, skip_empty_lines: false }) as string[][];
  } catch (err) {
    fail(`The CSV file could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (records.length > MAX_UPLOAD_ROWS + 1) fail(`The file has more than ${MAX_UPLOAD_ROWS.toLocaleString()} rows.`);
  return records.map((cells) => cells.map(clean));
}

function parseCsv(buf: Buffer, name: string): ParsedSheet[] {
  const sheet = sheetFromGrid(name, csvRecords(buf));
  return sheet ? [sheet] : [];
}

const MAX_SHEET_COLS = 512;

function cellText(cell: ExcelJS.Cell): string {
  try {
    const v = cell.value as unknown;
    if (v == null) return '';
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (typeof v === 'object' && v !== null && 'result' in v) {
      const r = (v as { result?: unknown }).result;
      return typeof r === 'boolean' ? (r ? 'TRUE' : 'FALSE') : clean(r);
    }
    if (typeof v === 'object' && v !== null && 'richText' in v) {
      return clean(((v as { richText?: Array<{ text?: string }> }).richText ?? []).map((p) => p.text ?? '').join(''));
    }
    if (typeof v === 'object' && v !== null && 'text' in v) return clean((v as { text?: unknown }).text);
    return clean(cell.text);
  } catch {
    return '';
  }
}

function decodeXml(s: string) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/** Sheet names in workbook order from xl/workbook.xml, so tabs ExcelJS skipped still get listed. */
async function zipSheetNames(buf: Buffer): Promise<string[]> {
  try {
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(buf);
    const xml = await zip.file('xl/workbook.xml')?.async('string');
    if (!xml) return [];
    const names: string[] = [];
    const tags = xml.match(/<sheet\b[^>]*\/?>/gi) ?? [];
    for (const tag of tags) {
      const m = /\sname="([^"]*)"/.exec(tag) ?? /\sname='([^']*)'/.exec(tag);
      if (m) names.push(decodeXml(m[1]));
    }
    return names;
  } catch {
    return [];
  }
}

async function loadWorkbook(buf: Buffer) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as unknown as ArrayBuffer, { ignoreNodes: ['drawing', 'legacyDrawing'] });
  } catch {
    try {
      await wb.xlsx.load(buf as unknown as ArrayBuffer);
    } catch {
      fail('The Excel file could not be read. Save it as .xlsx (Excel Workbook) and try again.');
    }
  }
  return wb;
}

function allWorksheets(wb: ExcelJS.Workbook, zipNames: string[]) {
  const seen = new Set<string>();
  const out: ExcelJS.Worksheet[] = [];
  for (const ws of wb.worksheets) {
    if (!ws || seen.has(ws.name)) continue;
    seen.add(ws.name);
    out.push(ws);
  }
  for (const name of zipNames) {
    if (seen.has(name)) continue;
    const ws = wb.getWorksheet(name);
    if (ws && !seen.has(ws.name)) {
      seen.add(ws.name);
      out.push(ws);
    }
  }
  return { sheets: out, missing: zipNames.filter((n) => !seen.has(n)) };
}

function worksheetRows(ws: ExcelJS.Worksheet) {
  const byRow = new Map<number, string[]>();
  ws.eachRow({ includeEmpty: true }, (row, n) => {
    const cells: string[] = [];
    row.eachCell({ includeEmpty: true }, (cell, col) => {
      if (col > MAX_SHEET_COLS) return;
      cells[col - 1] = cellText(cell);
    });
    byRow.set(n, Array.from(cells, (c) => c ?? ''));
  });
  const dim = ws.dimensions as { bottom?: number; right?: number } | undefined;
  let maxRow = Math.max(0, ...byRow.keys(), ws.rowCount || 0, ws.actualRowCount || 0, Number(dim?.bottom) || 0);
  maxRow = Math.min(maxRow, MAX_UPLOAD_ROWS);
  if (byRow.size === 0 && maxRow > 0) {
    const lastCol = Math.min(Math.max(ws.columnCount || 0, ws.actualColumnCount || 0, Number(dim?.right) || 1), MAX_SHEET_COLS);
    for (let n = 1; n <= maxRow; n++) {
      const cells: string[] = [];
      const row = ws.getRow(n);
      for (let c = 1; c <= lastCol; c++) cells[c - 1] = cellText(row.getCell(c));
      if (cells.some(Boolean)) byRow.set(n, cells);
    }
    maxRow = Math.max(0, ...byRow.keys());
  }
  const raw: Array<{ n: number; cells: string[] }> = [];
  for (let n = 1; n <= maxRow; n++) raw.push({ n, cells: byRow.get(n) ?? [] });
  return raw;
}

function gridFromRows(raw: Array<{ n: number; cells: string[] }>) {
  const grid: string[][] = [];
  for (const { n, cells } of raw) grid[n - 1] = cells;
  return Array.from(grid, (r) => r ?? []);
}

async function parseXlsx(buf: Buffer): Promise<ParsedSheet[]> {
  const wb = await loadWorkbook(buf);
  const zipNames = await zipSheetNames(buf);
  const { sheets } = allWorksheets(wb, zipNames);
  const out: ParsedSheet[] = [];
  let total = 0;
  for (const ws of sheets) {
    const raw = worksheetRows(ws);
    total += raw.length;
    if (total > MAX_UPLOAD_ROWS + Math.max(sheets.length, 1)) fail(`The file has more than ${MAX_UPLOAD_ROWS.toLocaleString()} rows.`);
    const sheet = toSheet(ws.name, raw);
    if (sheet) out.push(sheet);
  }
  return out;
}

/** Every row of every tab, with blank rows kept, so a copy can keep the original row positions. */
export async function readRawTabs(buf: Buffer, filename: string): Promise<Array<{ name: string; grid: string[][] }>> {
  checkFile(buf, filename);
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.csv' || ext === '.txt') return [{ name: path.basename(filename, ext) || 'Sheet1', grid: csvRecords(buf) }];
  const wb = await loadWorkbook(buf);
  const zipNames = await zipSheetNames(buf);
  const { sheets, missing } = allWorksheets(wb, zipNames);
  let total = 0;
  const tabs = sheets.map((ws) => {
    const grid = gridFromRows(worksheetRows(ws));
    total += grid.length;
    if (total > MAX_UPLOAD_ROWS + Math.max(sheets.length, 1)) fail(`The file has more than ${MAX_UPLOAD_ROWS.toLocaleString()} rows.`);
    return { name: ws.name, grid };
  });
  for (const name of missing) tabs.push({ name, grid: [] });
  return tabs;
}

function checkFile(buf: Buffer, filename: string) {
  if (!buf.length) fail('The file is empty.');
  if (buf.length > MAX_UPLOAD_BYTES) fail(`The file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`, 413);
  const ext = path.extname(filename).toLowerCase();
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
  const isOle = buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0;
  if (ext === '.xls' || isOle) fail('Old .xls files are not supported. Open the file in Excel and save it as .xlsx or .csv.');
  if (ext === '.xlsx' || ext === '.xlsm') {
    if (!isZip) fail('This file does not look like an Excel .xlsx workbook.');
  } else if (ext === '.csv' || ext === '.txt') {
    if (isZip) fail('This file looks like an Excel workbook. Rename it to .xlsx or export it as CSV.');
  } else {
    fail('Upload a .csv or .xlsx file.');
  }
}

/** Reads an uploaded CSV or .xlsx file into header-aligned string rows. Nothing in the file is executed. */
export async function parseUpload(buf: Buffer, filename: string): Promise<ParsedSheet[]> {
  checkFile(buf, filename);
  const ext = path.extname(filename).toLowerCase();
  const sheets = ext === '.xlsx' || ext === '.xlsm' ? await parseXlsx(buf) : parseCsv(buf, path.basename(filename, ext) || 'Sheet1');
  if (!sheets.length) fail('No rows were found in the file.');
  return sheets;
}
