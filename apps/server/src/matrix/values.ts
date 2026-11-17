import { parseFlag } from '../validation/check.js';

/** True/false spelling used by a column, so written values look like the ones around them. */
export type FlagStyle = { t: string; f: string };

const PAIRS: Array<[string, string]> = [
  ['true', 'false'],
  ['yes', 'no'],
  ['y', 'n'],
  ['1', '0'],
  ['x', ''],
  ['\u2713', ''],
  ['\u2714', ''],
  ['enabled', 'disabled'],
  ['granted', 'not granted'],
  ['on', 'off'],
];

function caseLike(sample: string, word: string) {
  if (!word) return word;
  if (sample === sample.toUpperCase()) return word.toUpperCase();
  if (sample[0] === sample[0].toUpperCase()) return word[0].toUpperCase() + word.slice(1);
  return word;
}

export function detectFlagStyle(values: string[]): FlagStyle {
  const seen = values.map((v) => v.trim()).filter(Boolean);
  for (const [t, f] of PAIRS) {
    const sample = seen.find((v) => v.toLowerCase() === t || (f && v.toLowerCase() === f));
    if (sample) return { t: caseLike(sample, t), f: caseLike(sample, f) };
  }
  return { t: 'TRUE', f: 'FALSE' };
}

export function formatFlag(b: boolean, style: FlagStyle) {
  return b ? style.t : style.f;
}

/** Whether two cells mean the same flag value, so unchanged cells are not rewritten. */
export function sameFlag(a: string, b: string) {
  const x = parseFlag(a);
  const y = parseFlag(b);
  return x !== null && x === y;
}

// Object access codes such as CRED, CRUD, R, "R/E", "CRED VA MA", "Read, Edit".
const CRUD_FLAGS = ['create', 'read', 'edit', 'delete', 'view_all', 'modify_all'] as const;
const NONE = new Set(['', '-', '--', 'n/a', 'na', 'none', 'no', 'no access', 'false', '0', 'n']);

export type CrudFlags = Record<(typeof CRUD_FLAGS)[number], boolean>;
export type CrudStyle = { useU: boolean; none: string; words: boolean; allSuffix: string };

export function parseCrud(raw: string): CrudFlags | null {
  const empty = Object.fromEntries(CRUD_FLAGS.map((f) => [f, false])) as CrudFlags;
  const s0 = raw.trim();
  if (NONE.has(s0.toLowerCase())) return empty;
  if (/controlled\s+by\s+(parent|account)/i.test(s0)) return null;
  if (['yes', 'y', 'x', 'true', '\u2713', '\u2714'].includes(s0.toLowerCase())) return { ...empty, read: true };
  let s = s0.toUpperCase();
  s = s
    .replace(/\(MERGE\)/g, '')
    .replace(/\(\s*ALL\s*\)/g, 'V')
    .replace(/VIEW\s*ALL(\s*RECORDS)?/g, 'V')
    .replace(/MODIFY\s*ALL(\s*RECORDS)?/g, 'M')
    .replace(/CREATE/g, 'C')
    .replace(/READ/g, 'R')
    .replace(/EDIT/g, 'E')
    .replace(/UPDATE/g, 'U')
    .replace(/DELETE/g, 'D')
    .replace(/\bVA\b/g, 'V')
    .replace(/\bMA\b/g, 'M')
    .replace(/[\s,/+|;&_.()-]/g, '');
  if (!s || /[^CRUEDVM]/.test(s)) return null;
  return {
    create: s.includes('C'),
    read: s.includes('R'),
    edit: s.includes('E') || s.includes('U'),
    delete: s.includes('D'),
    view_all: s.includes('V'),
    modify_all: s.includes('M'),
  };
}

export function detectCrudStyle(values: string[]): CrudStyle {
  const seen = values.map((v) => v.trim()).filter(Boolean);
  const none = seen.find((v) => NONE.has(v.toLowerCase())) ?? '';
  return {
    useU: seen.some((v) => /^[CRUDVMA\s,/+]*U[CRUDVMA\s,/+]*$/i.test(v)),
    none,
    words: seen.some((v) => /read|edit|create|delete/i.test(v)),
    allSuffix: seen.some((v) => /\(\s*all\s*\)/i.test(v)) ? ' (All)' : '',
  };
}

export function formatCrud(flags: Partial<Record<string, boolean | null>>, style: CrudStyle) {
  if (style.words) {
    const words = [
      flags.create && 'Create',
      flags.read && 'Read',
      flags.edit && 'Edit',
      flags.delete && 'Delete',
      flags.view_all && 'View All',
      flags.modify_all && 'Modify All',
    ].filter(Boolean);
    return words.length ? words.join(', ') : style.none;
  }
  const letters = `${flags.create ? 'C' : ''}${flags.read ? 'R' : ''}${flags.edit ? (style.useU ? 'U' : 'E') : ''}${flags.delete ? 'D' : ''}`;
  if (style.allSuffix) {
    const out = `${letters}${flags.view_all ? style.allSuffix : ''}`.trim();
    return out || style.none;
  }
  const extra = [flags.view_all && 'VA', flags.modify_all && 'MA'].filter(Boolean) as string[];
  const out = [letters, ...extra].filter(Boolean).join(' ');
  return out || style.none;
}

// Field access codes: R, RE, RW, E, "Read", "Edit", "Read/Edit", "Read Only".
export function parseFls(raw: string): { read: boolean; edit: boolean } | null {
  const s = raw.trim().toLowerCase();
  if (NONE.has(s) || s === 'hidden') return { read: false, edit: false };
  if (['r', 'read', 'ro', 'read only', 'readonly', 'read-only', 'yes', 'y', 'x', 'true', 'visible'].includes(s)) return { read: true, edit: false };
  if (['e', 'w', 'rw', 're', 'edit', 'read/edit', 'read edit', 'read/write', 'read write', 'editable', 'r/w', 'r/e'].includes(s)) return { read: true, edit: true };
  return null;
}

export type FlsStyle = { read: string; edit: string; none: string };

export function detectFlsStyle(values: string[]): FlsStyle {
  const seen = values.map((v) => v.trim()).filter(Boolean);
  const words = seen.some((v) => /read|edit/i.test(v));
  const editSample = seen.find((v) => parseFls(v)?.edit);
  const readSample = seen.find((v) => parseFls(v) && !parseFls(v)!.edit && parseFls(v)!.read);
  const none = seen.find((v) => parseFls(v) && !parseFls(v)!.read) ?? '';
  return {
    read: readSample ?? (words ? 'Read' : 'R'),
    edit: editSample ?? (words ? 'Edit' : 'RE'),
    none,
  };
}

export function formatFls(flags: Partial<Record<string, boolean | null>>, style: FlsStyle) {
  if (flags.edit) return style.edit;
  if (flags.read) return style.read;
  return style.none;
}
