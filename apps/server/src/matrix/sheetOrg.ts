import type { SheetOrgHint } from '@spi/shared';
import { normalizeOrgId } from '@spi/shared';

const ORG_ID_FIND = /\b(00D[a-zA-Z0-9]{12,15})\b/gi;
const ORG_ID_ONE = /\b00D[a-zA-Z0-9]{12,15}\b/i;
const ID_LABEL = /^(org\s*id|organization\s*id|organisation\s*id)$/i;
const NAME_LABEL = /^(org(\s*name)?|organization(\s*name)?|organisation(\s*name)?)$/i;
const NOT_ORG_NAME = /^(object|profile|persona|permission set|permission set group|user|role|create|read|edit|delete|api name|username)$/i;

function nextCell(row: string[], c: number) {
  for (let i = c + 1; i < row.length; i++) {
    const v = (row[i] ?? '').trim();
    if (v) return v;
  }
  return '';
}

/** Reads org Ids and names from About / Read Me labels and from any Salesforce org Id in the grid. */
export function readSheetOrg(tabs: Array<{ grid: string[][] }>): SheetOrgHint {
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const tab of tabs) {
    for (const row of tab.grid ?? []) {
      for (let c = 0; c < row.length; c++) {
        const cell = (row[c] ?? '').trim();
        if (!cell) continue;
        for (const m of cell.matchAll(ORG_ID_FIND)) ids.add(normalizeOrgId(m[1]));
        const next = nextCell(row, c);
        if (!next) continue;
        if (ID_LABEL.test(cell)) {
          const found = next.match(ORG_ID_ONE);
          if (found) ids.add(normalizeOrgId(found[0]));
          continue;
        }
        if (NAME_LABEL.test(cell) && !ORG_ID_ONE.test(next) && !NOT_ORG_NAME.test(next)) {
          names.add(next.replace(/\s*\([^)]*\)\s*$/, '').trim());
        }
      }
    }
  }
  return { orgIds: [...ids], orgNames: [...names].filter(Boolean) };
}
