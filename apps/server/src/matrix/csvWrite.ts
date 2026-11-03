import type { TabWrite } from './types.js';

export function csvEscape(cell: string): string {
  if (/[",\r\n]/.test(cell)) return `"${cell.replace(/"/g, '""')}"`;
  return cell;
}

/** Patch a CSV grid the same way an Excel tab is patched: change listed cells, then append extra rows. */
export function applyWriteToGrid(raw: string[][], w: TabWrite): string[][] {
  const width = Math.max(1, ...raw.map((r) => r.length), ...w.grid.map((r) => r.length));
  const grid = raw.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ''));
  for (const f of w.fills) {
    if (f.kind !== 'changed' && f.kind !== 'added') continue;
    if (f.r >= w.sourceRowCount) continue;
    while (grid.length <= f.r) grid.push(Array.from({ length: width }, () => ''));
    while (grid[f.r].length <= f.c) grid[f.r].push('');
    grid[f.r][f.c] = w.grid[f.r]?.[f.c] ?? '';
  }
  for (let r = w.sourceRowCount; r < w.grid.length; r++) {
    grid[r] = Array.from({ length: Math.max(width, w.grid[r]?.length ?? 0) }, (_, i) => w.grid[r]?.[i] ?? '');
  }
  return grid;
}

export function gridToCsv(grid: string[][]): string {
  return `${grid.map((row) => row.map((c) => csvEscape(c ?? '')).join(',')).join('\r\n')}\r\n`;
}
