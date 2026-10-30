import ExcelJS from 'exceljs';
import { FILL_COLORS, type RawTab, type TabWrite } from './types.js';

function plainValue(v: ExcelJS.CellValue): ExcelJS.CellValue {
  // Formulas would point at the original tab's layout; keep their last computed value instead.
  if (v && typeof v === 'object' && 'formula' in v) return ((v as { result?: ExcelJS.CellValue }).result ?? null) as ExcelJS.CellValue;
  if (v && typeof v === 'object' && 'sharedFormula' in v) return ((v as { result?: ExcelJS.CellValue }).result ?? null) as ExcelJS.CellValue;
  return v;
}

/**
 * Adds the update tabs to a workbook: the stored .xlsx (other tabs untouched) or, for a CSV source, a new
 * workbook holding the CSV as its first tab. Copied tabs keep the source tab's formatting, column widths,
 * and original cell values; only changed and added cells are overwritten (sky blue).
 */
export async function workbookWithTabs(opts: { original: Buffer | null; csvTab?: RawTab; writes: TabWrite[] }): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  if (opts.original) {
    await wb.xlsx.load(opts.original as unknown as ArrayBuffer);
  } else if (opts.csvTab) {
    const ws = wb.addWorksheet(opts.csvTab.name.replace(/[[\]:*?/\\]/g, '-').slice(0, 31) || 'Sheet1');
    opts.csvTab.grid.forEach((row, r) => row.forEach((v, c) => v !== '' && (ws.getCell(r + 1, c + 1).value = v)));
  }
  for (const w of opts.writes) {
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
          if (typeof s.value === 'boolean' && /^(true|false)$/i.test(value)) {
            cell.value = value.toLowerCase() === 'true';
            continue;
          }
        }
        if (value !== '') cell.value = value;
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
      ws.getCell(f.r + 1, f.c + 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${FILL_COLORS[f.kind]}` } };
    }
    for (const r of w.boldRows) {
      const srcRow = r - w.rowOffset + 1;
      // Copied rows keep the source tab's fonts.
      if (src && srcRow >= 1 && srcRow <= w.sourceRowCount) continue;
      ws.getRow(r + 1).font = { bold: true };
    }
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
