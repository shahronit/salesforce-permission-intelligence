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

function cellText(cell: ExcelJS.Cell): string {
  const v = cell.value as unknown;
  if (v == null) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'object' && v !== null && 'result' in v) {
    const r = (v as { result?: unknown }).result;
    return typeof r === 'boolean' ? (r ? 'TRUE' : 'FALSE') : clean(r);
  }
  return clean(cell.text);
}

async function loadWorkbook(buf: Buffer) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
  } catch {
    fail('The Excel file could not be read. Save it as .xlsx (Excel Workbook) and try again.');
  }
  return wb;
}

function worksheetRows(ws: ExcelJS.Worksheet) {
  const raw: Array<{ n: number; cells: string[] }> = [];
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    const cells: string[] = [];
    row.eachCell({ includeEmpty: true }, (cell, col) => {
      cells[col - 1] = cellText(cell);
    });
    raw.push({ n, cells: Array.from(cells, (c) => c ?? '') });
  });
  return raw;
}

async function parseXlsx(buf: Buffer): Promise<ParsedSheet[]> {
  const wb = await loadWorkbook(buf);
  const out: ParsedSheet[] = [];
  let total = 0;
  for (const ws of wb.worksheets) {
    const raw = worksheetRows(ws);
    total += raw.length;
    if (total > MAX_UPLOAD_ROWS + wb.worksheets.length) fail(`The file has more than ${MAX_UPLOAD_ROWS.toLocaleString()} rows.`);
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
  let total = 0;
  return wb.worksheets.map((ws) => {
    const grid: string[][] = [];
    for (const { n, cells } of worksheetRows(ws)) grid[n - 1] = cells;
    total += grid.length;
    if (total > MAX_UPLOAD_ROWS + wb.worksheets.length) fail(`The file has more than ${MAX_UPLOAD_ROWS.toLocaleString()} rows.`);
    return { name: ws.name, grid: Array.from(grid, (r) => r ?? []) };
  });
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
