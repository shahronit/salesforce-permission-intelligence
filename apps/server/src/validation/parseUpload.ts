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

type RawGrid = { name: string; grid: string[][] };

function fail(message: string, statusCode = 400): never {
  throw Object.assign(new Error(message), { statusCode });
}

function clean(v: unknown) {
  return String(v ?? '').replace(/\u0000/g, '').trim();
}

function filledCount(cells: string[]) {
  return cells.filter(Boolean).length;
}

/** First non-empty row, or a wider row below when that first row is a title. */
function headerStartIndex(raw: Array<{ cells: string[] }>) {
  const filled = raw.map((r, i) => ({ i, n: filledCount(r.cells) })).filter((x) => x.n > 0);
  if (!filled.length) return -1;
  const first = filled[0];
  if (first.n > 1) return first.i;
  const next = filled.slice(1, 12).find((x) => x.n > first.n);
  return next ? next.i : first.i;
}

function sheetAt(name: string, raw: Array<{ n: number; cells: string[] }>, start: number): ParsedSheet | null {
  if (start < 0 || start >= raw.length) return null;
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

/** Turns raw rows into a sheet: the header row, then data rows (blank rows dropped). */
function toSheet(name: string, raw: Array<{ n: number; cells: string[] }>): ParsedSheet | null {
  const start = headerStartIndex(raw);
  if (start < 0) return null;
  return sheetAt(name, raw, start);
}

/** 0-based grid rows in the first 10 lines that could be a header (at least two filled cells). */
export function headerRowCandidates(grid: string[][]): number[] {
  const out: number[] = [];
  for (let i = 0; i < Math.min(grid.length, 10); i++) {
    if (filledCount((grid[i] ?? []).map(clean)) >= 2) out.push(i);
  }
  return out;
}

/** Builds a sheet from every row of a tab (row 1 first), as read from Google Sheets or a workbook. */
export function sheetFromGrid(name: string, grid: string[][], headerRow0?: number): ParsedSheet | null {
  const raw = grid.map((cells, i) => ({ n: i + 1, cells: cells.map(clean) }));
  if (headerRow0 != null) return sheetAt(name, raw, headerRow0);
  return toSheet(name, raw);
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
const EXCELJS_IGNORE = ['drawing', 'legacyDrawing', 'vmlDrawing', 'headerFooter', 'oleObjects', 'controls', 'picture'];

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
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function xmlAttr(tag: string, name: string) {
  const m = new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(tag) ?? new RegExp(`\\s${name}='([^']*)'`, 'i').exec(tag);
  return m ? decodeXml(m[1]) : '';
}

function xmlTexts(xml: string, tag: string) {
  const out: string[] = [];
  const re = new RegExp(`<(?:[\\w.-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${tag}>`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) out.push(decodeXml(m[1]));
  return out;
}

function a1ToRowCol(ref: string) {
  const m = /^([A-Z]+)(\d+)$/i.exec(ref.trim());
  if (!m) return null;
  let col = 0;
  for (const ch of m[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { row: Number(m[2]), col };
}

function densify(sparse: string[][]) {
  return Array.from(sparse, (row) => (row ? Array.from(row, (c) => c ?? '') : []));
}

function parseSharedStrings(xml: string) {
  const out: string[] = [];
  const re = /<(?:[\w.-]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?si>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) out.push(clean(xmlTexts(m[1], 't').join('')));
  return out;
}

function cellFromXml(attrs: string, inner: string, strings: string[]) {
  const t = xmlAttr(attrs, 't').toLowerCase();
  if (t === 'inlinestr') return clean(xmlTexts(inner, 't').join(''));
  const v = xmlTexts(inner, 'v')[0] ?? '';
  if (t === 's') {
    const i = Number(v);
    return Number.isInteger(i) && i >= 0 ? (strings[i] ?? '') : '';
  }
  if (t === 'b') return v === '1' || v.toLowerCase() === 'true' ? 'TRUE' : 'FALSE';
  if (t === 'e') return '';
  return clean(v);
}

function gridFromSheetXml(xml: string, strings: string[]) {
  const sparse: string[][] = [];
  let last = 0;
  const re = /<(?:[\w.-]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?c>)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const pos = a1ToRowCol(xmlAttr(m[1], 'r'));
    if (!pos || pos.row > MAX_UPLOAD_ROWS || pos.col > MAX_SHEET_COLS || pos.col < 1) continue;
    const value = cellFromXml(m[1], m[2] ?? '', strings);
    if (!value) continue;
    const row = sparse[pos.row - 1] ?? (sparse[pos.row - 1] = []);
    row[pos.col - 1] = value;
    last = Math.max(last, pos.row);
  }
  sparse.length = last;
  return densify(sparse);
}

type Zip = {
  file(name: string | RegExp): { async(type: 'string'): Promise<string> } | null;
};

function zipText(zip: Zip, name: string) {
  return zip.file(name)?.async('string') ?? Promise.resolve('');
}

/** Cell values from the xlsx zip. Skips drawings/styles and the phantom used range Excel often stores. */
async function parseXlsxZip(buf: Buffer): Promise<RawGrid[] | null> {
  try {
    const { default: JSZip } = await import('jszip');
    const zip = (await JSZip.loadAsync(buf)) as Zip;
    const workbook = await zipText(zip, 'xl/workbook.xml');
    if (!workbook) return null;
    const relsXml = await zipText(zip, 'xl/_rels/workbook.xml.rels');
    const rels = new Map<string, string>();
    for (const tag of relsXml.match(/<Relationship\b[^>]*\/?>/gi) ?? []) {
      const id = xmlAttr(tag, 'Id');
      const target = xmlAttr(tag, 'Target').replace(/\\/g, '/');
      if (!id || !target) continue;
      const path = target.replace(/^\//, '');
      rels.set(id, path.startsWith('xl/') ? path : `xl/${path}`);
    }
    const stringsXml = await zipText(zip, 'xl/sharedStrings.xml');
    const strings = stringsXml ? parseSharedStrings(stringsXml) : [];
    const tabs: RawGrid[] = [];
    for (const tag of workbook.match(/<(?:[\w.-]+:)?sheet\b[^>]*\/?>/gi) ?? []) {
      const name = xmlAttr(tag, 'name');
      if (!name) continue;
      const rId = xmlAttr(tag, 'r:id') || xmlAttr(tag, 'id');
      const file = rId ? rels.get(rId) : '';
      if (!file || !/worksheets\//i.test(file)) {
        tabs.push({ name, grid: [] });
        continue;
      }
      const sheet = await zipText(zip, file);
      tabs.push({ name, grid: sheet ? gridFromSheetXml(sheet, strings) : [] });
    }
    return tabs.length ? tabs : null;
  } catch {
    return null;
  }
}

/** Sheet names in workbook order from xl/workbook.xml, so tabs ExcelJS skipped still get listed. */
async function zipSheetNames(buf: Buffer): Promise<string[]> {
  try {
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(buf);
    const xml = await zip.file('xl/workbook.xml')?.async('string');
    if (!xml) return [];
    return (xml.match(/<(?:[\w.-]+:)?sheet\b[^>]*\/?>/gi) ?? []).map((tag) => xmlAttr(tag, 'name')).filter(Boolean);
  } catch {
    return [];
  }
}

async function loadWorkbook(buf: Buffer) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as unknown as ArrayBuffer, { ignoreNodes: EXCELJS_IGNORE });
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

/** Only rows that actually have values. Excel's stored used range is often the whole grid and must not be walked. */
function worksheetRows(ws: ExcelJS.Worksheet) {
  const byRow = new Map<number, string[]>();
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    if (n > MAX_UPLOAD_ROWS) return;
    const cells: string[] = [];
    row.eachCell({ includeEmpty: false }, (cell, col) => {
      if (col > MAX_SHEET_COLS) return;
      const text = cellText(cell);
      if (text) cells[col - 1] = text;
    });
    if (cells.length) byRow.set(n, Array.from(cells, (c) => c ?? ''));
  });
  const maxRow = Math.min(Math.max(0, ...byRow.keys()), MAX_UPLOAD_ROWS);
  const raw: Array<{ n: number; cells: string[] }> = [];
  for (let n = 1; n <= maxRow; n++) raw.push({ n, cells: byRow.get(n) ?? [] });
  return raw;
}

function gridFromRows(raw: Array<{ n: number; cells: string[] }>) {
  const grid: string[][] = [];
  for (const { n, cells } of raw) grid[n - 1] = cells;
  return Array.from(grid, (r) => r ?? []);
}

async function gridsFromExcelJs(buf: Buffer): Promise<RawGrid[]> {
  const wb = await loadWorkbook(buf);
  const zipNames = await zipSheetNames(buf);
  const { sheets, missing } = allWorksheets(wb, zipNames);
  const tabs = sheets.map((ws) => ({ name: ws.name, grid: gridFromRows(worksheetRows(ws)) }));
  for (const name of missing) tabs.push({ name, grid: [] });
  return tabs;
}

async function gridsFromXlsx(buf: Buffer): Promise<RawGrid[]> {
  return (await parseXlsxZip(buf)) ?? (await gridsFromExcelJs(buf));
}

function assertRowBudget(tabs: RawGrid[]) {
  let total = 0;
  for (const t of tabs) {
    total += t.grid.length;
    if (total > MAX_UPLOAD_ROWS + Math.max(tabs.length, 1)) fail(`The file has more than ${MAX_UPLOAD_ROWS.toLocaleString()} rows.`);
  }
}

/** Every row of every tab, with blank rows kept, so a copy can keep the original row positions. */
export async function readRawTabs(buf: Buffer, filename: string): Promise<RawGrid[]> {
  checkFile(buf, filename);
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.csv' || ext === '.txt') return [{ name: path.basename(filename, ext) || 'Sheet1', grid: csvRecords(buf) }];
  const tabs = await gridsFromXlsx(buf);
  assertRowBudget(tabs);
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
  const tabs = await readRawTabs(buf, filename);
  const sheets = tabs.map((t) => sheetFromGrid(t.name, t.grid)).filter((s): s is ParsedSheet => Boolean(s));
  if (!sheets.length) fail('No rows were found in the file.');
  return sheets;
}
