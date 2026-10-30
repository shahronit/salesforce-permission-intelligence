export type FillKind = 'changed' | 'added' | 'unchecked' | 'note';

/** RGB hex (no #) for each highlight. */
export const FILL_COLORS: Record<FillKind, string> = {
  changed: '87CEEB',
  added: '87CEEB',
  unchecked: 'E7E6E6',
  note: 'DDEBF7',
};

/** A new tab to add to the linked workbook. Row and column indexes are 0-based. */
export type TabWrite = {
  title: string;
  /** Tab the table was copied from, so Excel writers can carry over its formatting. */
  sourceTab: string | null;
  /** Source sheet row r (1-based) is written to row r + rowOffset of the new tab. */
  rowOffset: number;
  /** Rows of the source tab that were copied (1-based count), to tell copied rows from appended ones. */
  sourceRowCount: number;
  grid: string[][];
  fills: Array<{ r: number; c: number; kind: FillKind }>;
  boldRows: number[];
};

/** A sheet as read from a source: every row, including blank rows and rows above the header. */
export type RawTab = { name: string; grid: string[][] };

export type WriteResult = { tabs: string[]; url: string | null; file: string | null; filename: string | null };

/** Excel and Google tab names: at most 31 characters, none of []:*?/\ and unique in the workbook. */
export function uniqueTabTitle(base: string, existing: Iterable<string>) {
  const taken = new Set([...existing].map((s) => s.toLowerCase()));
  const clean = base.replace(/[[\]:*?/\\]/g, '-').replace(/^'+|'+$/g, '').trim().slice(0, 31) || 'Updated';
  if (!taken.has(clean.toLowerCase())) return clean;
  for (let i = 2; i < 1000; i++) {
    const suffix = ` (${i})`;
    const t = `${clean.slice(0, 31 - suffix.length)}${suffix}`;
    if (!taken.has(t.toLowerCase())) return t;
  }
  throw new Error('Could not find a free tab name');
}
