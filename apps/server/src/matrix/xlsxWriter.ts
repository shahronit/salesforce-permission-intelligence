import ExcelJS from 'exceljs';
import { FILL_COLORS, type RawTab, type TabWrite } from './types.js';

function plainValue(v: ExcelJS.CellValue): ExcelJS.CellValue {
  // Formulas would point at the original tab's layout; keep their last computed value instead.
  if (v && typeof v === 'object' && 'formula' in v) return ((v as { result?: ExcelJS.CellValue }).result ?? null) as ExcelJS.CellValue;
  if (v && typeof v === 'object' && 'sharedFormula' in v) return ((v as { result?: ExcelJS.CellValue }).result ?? null) as ExcelJS.CellValue;
  return v;
}

function paint(cell: ExcelJS.Cell, kind: TabWrite['fills'][number]['kind']) {
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${FILL_COLORS[kind]}` } };
}

function writeCellValue(cell: ExcelJS.Cell, value: string, previous?: ExcelJS.CellValue) {
  if (typeof previous === 'boolean' && /^(true|false)$/i.test(value)) {
    cell.value = value.toLowerCase() === 'true';
    return;
  }
  if (value === '') {
    if (previous !== undefined) cell.value = null;
    return;
  }
  cell.value = value;
}

/** Patch an existing tab: update changed cells in place and append rows the org has that the sheet did not list. */
function applyInPlace(ws: ExcelJS.Worksheet, w: TabWrite) {
  for (const f of w.fills) {
    if (f.kind !== 'changed' && f.kind !== 'added') continue;
    if (f.r >= w.sourceRowCount) continue;
    const cell = ws.getCell(f.r + 1, f.c + 1);
    writeCellValue(cell, w.grid[f.r]?.[f.c] ?? '', cell.value);
    paint(cell, f.kind);
  }
  for (let r = w.sourceRowCount; r < w.grid.length; r++) {
    const row = w.grid[r] ?? [];
    row.forEach((v, c) => v !== '' && (ws.getCell(r + 1, c + 1).value = v));
    w.fills.filter((f) => f.r === r).forEach((f) => paint(ws.getCell(f.r + 1, f.c + 1), f.kind));
  }
}

/**
 * Uploads: original tabs are edited in place (sky blue) and extra org rows are appended when the write includes them.
 * Writes whose title matches a source tab stay on that tab. Other writes (if any) become new worksheets.
 */
export async function workbookWithTabs(opts: { original: Buffer | null; csvTab?: RawTab; writes: TabWrite[] }): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  if (opts.original) {
    await wb.xlsx.load(opts.original as unknown as ArrayBuffer, { ignoreNodes: ['drawing', 'legacyDrawing', 'vmlDrawing'] });
  } else if (opts.csvTab) {
    const ws = wb.addWorksheet(opts.csvTab.name.replace(/[[\]:*?/\\]/g, '-').slice(0, 31) || 'Sheet1');
    opts.csvTab.grid.forEach((row, r) => row.forEach((v, c) => v !== '' && (ws.getCell(r + 1, c + 1).value = v)));
  }
  for (const w of opts.writes) {
    const existing = w.sourceTab ? wb.getWorksheet(w.sourceTab) : undefined;
    if (existing && w.title === w.sourceTab) {
      applyInPlace(existing, w);
      continue;
    }
    const ws = wb.addWorksheet(w.title);
    const src = w.sourceTab ? wb.getWorksheet(w.sourceTab) : undefined;
    if (src) {
      src.columns?.forEach((col, i) => {
        if (col.width) ws.getColumn(i + 1).width = col.width;
        if (col.hidden) ws.getColumn(i + 1).hidden = true;
      });
      for (let r = 1; r <= w.sourceRowCount; r++) {
        const height = src.getRow(r).height;
        if (height) ws.getRow(r + w.rowOffset).height = height;
      }
      const frozen = src.views?.find((v) => v.state === 'frozen') as { xSplit?: number; ySplit?: number } | undefined;
      if (frozen) ws.views = [{ state: 'frozen', xSplit: frozen.xSplit ?? 0, ySplit: (frozen.ySplit ?? 0) + w.rowOffset }];
    }
    const changed = new Set(w.fills.filter((f) => f.kind === 'changed' || f.kind === 'added').map((f) => `${f.r}:${f.c}`));
    w.grid.forEach((row, r) => {
      const srcRow = r - w.rowOffset + 1;
      const copied = src && srcRow >= 1 && srcRow <= w.sourceRowCount;
      const width = Math.max(row.length, copied ? src!.getRow(srcRow).cellCount : 0);
      for (let c = 0; c < width; c++) {
        const cell = ws.getCell(r + 1, c + 1);
        const value = row[c] ?? '';
        if (copied) {
          const s = src!.getCell(srcRow, c + 1);
          if (s.style && Object.keys(s.style).length) cell.style = JSON.parse(JSON.stringify(s.style));
          if (!changed.has(`${r}:${c}`)) {
            const v = plainValue(s.value);
            if (v !== null && v !== undefined && v !== '') cell.value = v;
            continue;
          }
          writeCellValue(cell, value, s.value);
          continue;
        }
        writeCellValue(cell, value);
      }
    });
    for (const range of src ? ((src.model as { merges?: string[] }).merges ?? []) : []) {
      const [a, b] = range.split(':');
      const tl = src!.getCell(a);
      const br = src!.getCell(b ?? a);
      if (Number(br.row) > w.sourceRowCount) continue;
      try {
        ws.mergeCells(Number(tl.row) + w.rowOffset, Number(tl.col), Number(br.row) + w.rowOffset, Number(br.col));
      } catch {
        /* overlapping ranges in the source: keep the cells unmerged */
      }
    }
    for (const f of w.fills) {
      paint(ws.getCell(f.r + 1, f.c + 1), f.kind);
    }
    for (const r of w.boldRows) {
      const srcRow = r - w.rowOffset + 1;
      if (src && srcRow >= 1 && srcRow <= w.sourceRowCount) continue;
      ws.getRow(r + 1).font = { bold: true };
    }
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
