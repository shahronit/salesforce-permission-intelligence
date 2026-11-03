import ExcelJS from 'exceljs';
import type { BlockSubjectType } from '@spi/shared';
import { getDb } from '../db/client.js';
import { AccessModel, cellAccess, matrixRows, OBJECT_FLAGS, type CellAccess, type ResolvedBlockSubject, type Tri } from './accessModel.js';
import { uniqueTabTitle } from './types.js';

/** Column headings under each subject, in the reference matrix's order. */
export const BLOCK_HEADINGS = ['C', 'R', 'U', 'D', 'View All', 'Edit All', 'FLS'] as const;
export const BLOCK_WIDTH = BLOCK_HEADINGS.length;
/** Rows of a generated tab (1-based): subject names, a detail line, then the column headings. */
export const SUBJECT_ROW = 3;
export const DETAIL_ROW = 4;
export const HEADING_ROW = 5;
const LABEL_COL = 2;
const FIRST_BLOCK_COL = 3;

export const MATRIX_TABS = ['profiles', 'permission_sets', 'permission_set_groups', 'personas', 'roles'] as const;
export type MatrixTab = (typeof MATRIX_TABS)[number];
export const MATRIX_TAB_TITLES: Record<MatrixTab, string> = {
  profiles: 'Profiles',
  permission_sets: 'Permission Sets',
  permission_set_groups: 'Permission Set Groups',
  personas: 'Personas',
  roles: 'Roles',
};

type Subject = { name: string; description: string | null; detail: string; resolved: ResolvedBlockSubject };
type TabSpec = { tab: MatrixTab; title: string; subjectLabel: string; detailLabel: string; type: BlockSubjectType; subjects: Subject[]; skipped: string[] };

const COLORS = {
  subject: 'FF1F4E79',
  detail: 'FFDDEBF7',
  heading: 'FFD9E1F2',
  yes: 'FFE2EFDA',
  some: 'FFFFEB9C',
  border: 'FFBFBFBF',
};

const thin = { style: 'thin' as const, color: { argb: COLORS.border } };
const BORDER = { top: thin, left: thin, bottom: thin, right: thin };
const fill = (argb: string): ExcelJS.Fill => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });

function yn(v: Tri) {
  return v === 'some' ? 'Y*' : v ? 'Y' : 'N';
}

function blockValues(c: CellAccess): string[] {
  return [...OBJECT_FLAGS.map((k) => yn(c[k])), c.fls === null ? '' : c.fls === 'some' ? 'R*' : c.fls];
}

function collectTabs(model: AccessModel, runId: string, include: Set<MatrixTab>): TabSpec[] {
  const db = getDb();
  const tabs: TabSpec[] = [];
  const add = (spec: Omit<TabSpec, 'subjects' | 'skipped'>, items: Array<{ name: string; description: string | null; detail: (r: ResolvedBlockSubject) => string }>) => {
    if (!include.has(spec.tab)) return;
    const subjects: Subject[] = [];
    const skipped: string[] = [];
    for (const it of items) {
      const resolved = model.resolve(spec.type, it.name);
      if (!resolved.found || !resolved.members.length) {
        skipped.push(`${it.name}${resolved.notInRun ? ` (${resolved.notInRun})` : ''}`);
        continue;
      }
      subjects.push({ name: it.name, description: it.description, detail: it.detail(resolved), resolved });
    }
    tabs.push({ ...spec, subjects, skipped });
  };

  const profiles = db.prepare('SELECT name, user_license, description FROM sf_profiles WHERE run_id = ? ORDER BY name').all(runId) as Array<{
    name: string;
    user_license: string | null;
    description: string | null;
  }>;
  add(
    { tab: 'profiles', title: 'Profiles', subjectLabel: 'Profile', detailLabel: 'User License', type: 'profile' },
    profiles.map((p) => ({ name: p.name, description: p.description, detail: () => p.user_license ?? '' })),
  );

  const sets = db
    .prepare(
      `SELECT label, api_name, description, license FROM sf_permission_sets
       WHERE run_id = ? AND COALESCE(is_owned_by_profile, 0) = 0 AND COALESCE(type, '') NOT IN ('Group', 'Session') ORDER BY label`,
    )
    .all(runId) as Array<{ label: string | null; api_name: string; description: string | null; license: string | null }>;
  add(
    { tab: 'permission_sets', title: 'Permission Sets', subjectLabel: 'Permission Set', detailLabel: 'API Name', type: 'permission_set' },
    sets.map((s) => ({ name: s.label || s.api_name, description: s.description, detail: () => [s.api_name, s.license].filter(Boolean).join(' · ') })),
  );

  const groups = db.prepare('SELECT developer_name, master_label, description, id FROM sf_psg WHERE run_id = ? ORDER BY master_label').all(runId) as Array<{
    developer_name: string;
    master_label: string | null;
    description: string | null;
    id: string;
  }>;
  const components = db.prepare('SELECT permission_set_name, is_muting FROM sf_psg_components WHERE run_id = ? AND permission_set_group_id = ? ORDER BY permission_set_name');
  add(
    { tab: 'permission_set_groups', title: 'Permission Set Groups', subjectLabel: 'Permission Set Group', detailLabel: 'Permission Sets', type: 'permission_set_group' },
    groups.map((g) => ({
      name: g.master_label || g.developer_name,
      description: g.description,
      detail: () =>
        (components.all(runId, g.id) as Array<{ permission_set_name: string | null; is_muting: number | null }>)
          .map((c) => `${c.permission_set_name ?? '?'}${c.is_muting ? ' (muting)' : ''}`)
          .join(', '),
    })),
  );

  const personaNames = new Map<string, { name: string; description: string | null }>();
  for (const p of db.prepare('SELECT name, description FROM personas ORDER BY name').all() as Array<{ name: string; description: string | null }>) {
    personaNames.set(p.name.trim().toLowerCase(), p);
  }
  const run = db.prepare('SELECT name FROM runs WHERE id = ?').get(runId) as { name: string | null } | undefined;
  const fromRun = /^user persona\s*-\s*(.+)$/i.exec(run?.name ?? '')?.[1]?.trim();
  if (fromRun && !personaNames.has(fromRun.toLowerCase())) personaNames.set(fromRun.toLowerCase(), { name: fromRun, description: null });
  add(
    { tab: 'personas', title: 'Personas', subjectLabel: 'Persona', detailLabel: 'Profile', type: 'persona' },
    [...personaNames.values()].map((p) => ({
      name: p.name,
      description: p.description,
      detail: (r) =>
        r.holders
          .filter((h) => h.kind === 'Profile')
          .map((h) => h.name)
          .join(', '),
    })),
  );

  const roles = db
    .prepare(
      `SELECT r.name, r.developer_name, COUNT(u.id) AS users FROM sf_roles r LEFT JOIN sf_users u ON u.run_id = r.run_id AND u.user_role_id = r.id
       WHERE r.run_id = ? GROUP BY r.id ORDER BY r.name`,
    )
    .all(runId) as Array<{ name: string; developer_name: string | null; users: number }>;
  add(
    { tab: 'roles', title: 'Roles', subjectLabel: 'Role', detailLabel: 'Users', type: 'role' },
    roles.map((r) => ({ name: r.name, description: null, detail: () => `${r.users} user${r.users === 1 ? '' : 's'}` })),
  );
  return tabs;
}

function writeBlockTab(ws: ExcelJS.Worksheet, model: AccessModel, spec: TabSpec) {
  const rows = matrixRows(
    model,
    spec.subjects.map((s) => s.resolved.members),
  );
  const apiCol = FIRST_BLOCK_COL + spec.subjects.length * BLOCK_WIDTH;
  const notesCol = apiCol + 1;

  ws.getColumn(1).width = 2;
  ws.getColumn(LABEL_COL).width = 42;
  const label = (r: number, text: string) => {
    const cell = ws.getCell(r, LABEL_COL);
    cell.value = text;
    cell.font = { bold: true };
    cell.alignment = { vertical: 'middle' };
    cell.border = BORDER;
  };
  label(SUBJECT_ROW, spec.subjectLabel);
  label(DETAIL_ROW, spec.detailLabel);
  label(HEADING_ROW, 'Object');
  ws.getCell(HEADING_ROW, LABEL_COL).fill = fill(COLORS.heading);

  spec.subjects.forEach((s, i) => {
    const start = FIRST_BLOCK_COL + i * BLOCK_WIDTH;
    const end = start + BLOCK_WIDTH - 1;
    ws.mergeCells(SUBJECT_ROW, start, SUBJECT_ROW, end);
    ws.mergeCells(DETAIL_ROW, start, DETAIL_ROW, end);
    const head = ws.getCell(SUBJECT_ROW, start);
    head.value = s.description ? `${s.name}\n\n${s.description}` : s.name;
    head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    head.fill = fill(COLORS.subject);
    head.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    head.border = BORDER;
    const detail = ws.getCell(DETAIL_ROW, start);
    detail.value = s.detail;
    detail.fill = fill(COLORS.detail);
    detail.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    detail.border = BORDER;
    BLOCK_HEADINGS.forEach((h, k) => {
      const cell = ws.getCell(HEADING_ROW, start + k);
      cell.value = h;
      cell.font = { bold: true };
      cell.fill = fill(COLORS.heading);
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = BORDER;
      ws.getColumn(start + k).width = h.length > 2 ? 9 : 5;
    });
  });
  for (const [c, text, width] of [
    [apiCol, 'API Name', 40],
    [notesCol, 'Notes', 50],
  ] as const) {
    const cell = ws.getCell(HEADING_ROW, c);
    cell.value = text;
    cell.font = { bold: true };
    cell.fill = fill(COLORS.heading);
    cell.border = BORDER;
    ws.getColumn(c).width = width;
  }
  ws.getRow(SUBJECT_ROW).height = spec.subjects.some((s) => s.description) ? 75 : 30;
  ws.getRow(DETAIL_ROW).height = 30;

  rows.forEach((row, i) => {
    const r = HEADING_ROW + 1 + i;
    const name = ws.getCell(r, LABEL_COL);
    name.value = row.label;
    name.border = BORDER;
    spec.subjects.forEach((s, j) => {
      const start = FIRST_BLOCK_COL + j * BLOCK_WIDTH;
      blockValues(cellAccess(model, s.resolved.members, row.object, row.recordType?.developerName ?? null)).forEach((v, k) => {
        const cell = ws.getCell(r, start + k);
        cell.value = v || null;
        cell.alignment = { horizontal: 'center' };
        cell.border = BORDER;
        if (v.endsWith('*')) {
          cell.fill = fill(COLORS.some);
          cell.note = 'Only some of the users in this role have this access.';
        } else if (v === 'Y' || v === 'R/W' || v === 'R') cell.fill = fill(COLORS.yes);
        else if (v === 'N') cell.font = { color: { argb: 'FF808080' } };
      });
    });
    ws.getCell(r, apiCol).value = row.api;
    ws.getCell(r, apiCol).border = BORDER;
    ws.getCell(r, notesCol).border = BORDER;
    if (row.recordType) ws.getCell(r, notesCol).value = 'Create needs this record type to be assigned; the other rights apply to the whole object.';
  });
  if (!rows.length) ws.getCell(HEADING_ROW + 1, LABEL_COL).value = 'No object access found for these subjects in this run.';
  ws.views = [{ state: 'frozen', xSplit: LABEL_COL, ySplit: HEADING_ROW }];
  return rows.length;
}

function writeRoleHierarchy(ws: ExcelJS.Worksheet, runId: string) {
  const db = getDb();
  const roles = db.prepare('SELECT id, name, developer_name, parent_role_id FROM sf_roles WHERE run_id = ?').all(runId) as Array<{
    id: string;
    name: string;
    developer_name: string | null;
    parent_role_id: string | null;
  }>;
  const users = db.prepare('SELECT name, username, user_role_id FROM sf_users WHERE run_id = ? AND user_role_id IS NOT NULL ORDER BY name').all(runId) as Array<{
    name: string | null;
    username: string;
    user_role_id: string;
  }>;
  const byId = new Map(roles.map((r) => [r.id, r]));
  const children = new Map<string, typeof roles>();
  for (const r of roles) {
    const parent = r.parent_role_id && byId.has(r.parent_role_id) ? r.parent_role_id : '';
    children.set(parent, [...(children.get(parent) ?? []), r]);
  }
  const headers = ['Role', 'API Name', 'Parent Role', 'Level', 'Users', 'User Names'];
  ws.getColumn(1).width = 2;
  headers.forEach((h, i) => {
    const cell = ws.getCell(HEADING_ROW, LABEL_COL + i);
    cell.value = h;
    cell.font = { bold: true };
    cell.fill = fill(COLORS.heading);
    cell.border = BORDER;
    ws.getColumn(LABEL_COL + i).width = [40, 32, 32, 8, 8, 60][i];
  });
  const title = ws.getCell(SUBJECT_ROW, LABEL_COL);
  title.value = 'Role Hierarchy';
  title.font = { bold: true, size: 13 };
  let r = HEADING_ROW + 1;
  const seen = new Set<string>();
  const walk = (parent: string, level: number) => {
    for (const role of (children.get(parent) ?? []).sort((a, b) => a.name.localeCompare(b.name))) {
      if (seen.has(role.id)) continue;
      seen.add(role.id);
      const holders = users.filter((u) => u.user_role_id === role.id);
      const values = [
        role.name,
        role.developer_name ?? '',
        role.parent_role_id ? (byId.get(role.parent_role_id)?.name ?? role.parent_role_id) : '',
        level + 1,
        holders.length,
        holders.map((u) => u.name ?? u.username).join(', '),
      ];
      values.forEach((v, i) => {
        const cell = ws.getCell(r, LABEL_COL + i);
        cell.value = v;
        cell.border = BORDER;
        if (i === 0) cell.alignment = { indent: level };
      });
      r++;
      walk(role.id, level + 1);
    }
  };
  walk('', 0);
  if (r === HEADING_ROW + 1) ws.getCell(r, LABEL_COL).value = 'No roles were extracted in this run.';
  ws.views = [{ state: 'frozen', ySplit: HEADING_ROW }];
  return roles.length;
}

function emptyTabMessage(spec: TabSpec) {
  return spec.tab === 'personas'
    ? 'No personas found for this run. Add personas and map them to profiles or permission sets under Persona Management, then download again.'
    : `No ${spec.title.toLowerCase()} with object access were found in this run.`;
}

function writeSpecSheet(wb: ExcelJS.Workbook, model: AccessModel, spec: TabSpec) {
  const title = uniqueTabTitle(spec.title, wb.worksheets.map((w) => w.name));
  const ws = wb.addWorksheet(title);
  if (!spec.subjects.length) ws.getCell(SUBJECT_ROW, LABEL_COL).value = emptyTabMessage(spec);
  else writeBlockTab(ws, model, spec);
  return title;
}

/**
 * Adds selected org-inventory tabs that are not already in the workbook. Does not add every generator tab —
 * only the ids passed in. Roles also adds Role Hierarchy when that sheet is missing.
 */
export function appendOrgTabs(wb: ExcelJS.Workbook, runId: string, include: readonly MatrixTab[]): string[] {
  const existing = new Set(wb.worksheets.map((w) => w.name.trim().toLowerCase()));
  const wanted = include.filter((id): id is MatrixTab => (MATRIX_TABS as readonly string[]).includes(id) && !existing.has(MATRIX_TAB_TITLES[id].toLowerCase()));
  if (!wanted.length) return [];
  const model = new AccessModel(runId);
  const added: string[] = [];
  for (const spec of collectTabs(model, runId, new Set(wanted))) {
    if (existing.has(spec.title.toLowerCase())) continue;
    const title = writeSpecSheet(wb, model, spec);
    existing.add(title.toLowerCase());
    added.push(title);
  }
  if (wanted.includes('roles') && !existing.has('role hierarchy')) {
    writeRoleHierarchy(wb.addWorksheet('Role Hierarchy'), runId);
    added.push('Role Hierarchy');
  }
  return added;
}

export async function appendOrgTabsToBuffer(buf: Buffer, runId: string, include: readonly MatrixTab[]): Promise<{ buffer: Buffer; added: string[] }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer, { ignoreNodes: ['drawing', 'legacyDrawing', 'vmlDrawing'] });
  const added = appendOrgTabs(wb, runId, include);
  return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), added };
}

/**
 * Builds the security matrix workbook for a completed run: one tab per subject category in the reference
 * block layout, a role hierarchy tab, and an About tab. Read-only: it only reads the run's local rows.
 */
export async function buildSecurityMatrix(runId: string, include: MatrixTab[] = [...MATRIX_TABS]) {
  const db = getDb();
  const run = db.prepare('SELECT name, org_name, org_id, environment_label, status, finished_at FROM runs WHERE id = ?').get(runId) as
    | { name: string | null; org_name: string | null; org_id: string | null; environment_label: string | null; status: string; finished_at: string | null }
    | undefined;
  if (!run) throw Object.assign(new Error('Run not found'), { statusCode: 404 });
  if (!run.status.startsWith('Completed')) throw Object.assign(new Error('The security matrix can be built once the run has completed.'), { statusCode: 409 });

  const model = new AccessModel(runId);
  const tabs = collectTabs(model, runId, new Set(include));
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Salesforce Permission Intelligence';
  wb.created = new Date();
  const about = wb.addWorksheet('About');
  const counts: string[][] = [];
  for (const spec of tabs) {
    const ws = wb.addWorksheet(spec.title);
    if (!spec.subjects.length) {
      ws.getCell(SUBJECT_ROW, LABEL_COL).value = emptyTabMessage(spec);
      counts.push([spec.title, '0', spec.skipped.length ? `Not shown: ${spec.skipped.join('; ')}` : '']);
      continue;
    }
    const rows = writeBlockTab(ws, model, spec);
    counts.push([spec.title, `${spec.subjects.length} subject(s), ${rows} object row(s)`, spec.skipped.length ? `Not shown: ${spec.skipped.join('; ')}` : '']);
  }
  if (include.includes('roles')) {
    const n = writeRoleHierarchy(wb.addWorksheet('Role Hierarchy'), runId);
    counts.push(['Role Hierarchy', `${n} role(s)`, '']);
  }

  about.getColumn(1).width = 2;
  about.getColumn(2).width = 28;
  about.getColumn(3).width = 60;
  about.getColumn(4).width = 80;
  const lines: Array<[string, string, string?]> = [
    ['Security matrix', ''],
    ['Org', `${run.org_name ?? 'Unknown'} (${run.environment_label ?? 'Unknown'})`],
    ['Org ID', run.org_id ?? 'Unknown'],
    ['Run', run.name ?? runId],
    ['Run finished', run.finished_at ?? ''],
    ['Generated', new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC'],
    ['', ''],
    ['Legend', ''],
    ['C R U D', 'Create, Read, Update (Edit), Delete on the object. Y = granted, N = not granted.'],
    ['View All / Edit All', 'View All Records and Modify All Records on the object.'],
    ['FLS', model.hasFls ? 'R/W = at least one field is editable, R = fields are read-only, blank = no field access.' : 'Field-level security was not extracted in this run, so FLS is blank.'],
    ['Record type rows', 'Objects with record types have one row per record type. Create needs the record type to be assigned; the other rights apply to the whole object.'],
    ['Y* (Roles tab)', 'Only some of the users in the role have this access.'],
    ['API Name column', 'Object or Object.RecordType API names. Keep this column so Security Matrix Sync can match rows exactly.'],
    ['', ''],
    ['Tabs', ''],
  ];
  lines.forEach(([a, b], i) => {
    about.getCell(i + 1, 2).value = a;
    about.getCell(i + 1, 3).value = b;
    about.getCell(i + 1, 2).font = { bold: true, size: i === 0 ? 14 : 11 };
    about.getCell(i + 1, 3).alignment = { wrapText: true, vertical: 'top' };
  });
  counts.forEach(([a, b, c], i) => {
    const r = lines.length + 1 + i;
    about.getCell(r, 2).value = a;
    about.getCell(r, 3).value = b;
    about.getCell(r, 4).value = c;
    about.getCell(r, 4).alignment = { wrapText: true, vertical: 'top' };
  });
  about.getCell(lines.length + counts.length + 2, 2).value = 'Read-only audit: nothing was changed in Salesforce.';
  about.getCell(lines.length + counts.length + 2, 2).font = { italic: true, color: { argb: 'FF595959' } };

  const stem = (run.name ?? 'run').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || 'run';
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
  return {
    buffer: Buffer.from(await wb.xlsx.writeBuffer()),
    filename: `${stem}_security_matrix_${stamp}.xlsx`,
    tabs: counts.map((c) => c[0]),
  };
}
