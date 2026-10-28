import { getDb } from '../db/client.js';

const BOOLEAN_INT_COLUMNS = new Set([
  'is_owned_by_profile',
  'is_profile',
  'is_muting',
  'is_custom',
  'has_activation_required',
  'is_active',
  'is_sandbox',
]);

/** Export value for a stored cell: 0/1 flag columns become TRUE/FALSE to match the text booleans. */
export function exportValue(column: string, value: unknown): unknown {
  if (value === undefined) return null;
  if (BOOLEAN_INT_COLUMNS.has(column) && typeof value === 'number') return value ? 'TRUE' : 'FALSE';
  return value;
}

export function countRows(table: string, where: string, params: unknown[]): number {
  return (getDb().prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE (${where})`).get(...params) as { c: number }).c;
}

/**
 * Pages through a table by rowid (or, for views, by a column holding the base table rowid). Each page is
 * fully materialised, so no statement stays open between pages and callers may yield to the event loop
 * (other requests share the connection).
 */
export function* pagedRows(
  table: string,
  columns: string[],
  where: string,
  params: unknown[],
  pageSize = 5_000,
  key = 'rowid',
): Generator<unknown[][]> {
  const stmt = getDb()
    .prepare(`SELECT ${key} AS __rid, ${columns.join(', ')} FROM ${table} WHERE (${where}) AND ${key} > ? ORDER BY ${key} LIMIT ?`)
    .raw(true);
  let after = Number.MIN_SAFE_INTEGER;
  for (;;) {
    const page = stmt.all(...params, after, pageSize) as unknown[][];
    if (page.length === 0) return;
    after = page[page.length - 1][0] as number;
    yield page.map((r) => columns.map((c, i) => exportValue(c, r[i + 1])));
    if (page.length < pageSize) return;
  }
}

export function* flattenPages(pages: Iterable<unknown[][]>): Generator<unknown[]> {
  for (const page of pages) yield* page;
}

export function tableColumns(table: string, exclude: string[] = []): string[] {
  const info = getDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return info.map((c) => c.name).filter((n) => !exclude.includes(n));
}
