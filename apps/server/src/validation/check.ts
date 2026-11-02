import fs from 'node:fs';
import path from 'node:path';
import {
  ACCESS_TYPES,
  accessTypeDef,
  mappingProblems,
  subjectsMatchPersona,
  type AccessTypeDef,
  type SubjectType,
  type ValidationCheckBody,
  type ValidationResult,
} from '@spi/shared';
import { config } from '../config.js';
import { getDb, nowIso } from '../db/client.js';
import { getRunScope, personaFromRunId } from '../jobs/scope.js';
import type { ParsedSheet } from './parseUpload.js';
import { SubjectResolver, parseSubjectType, type ResolvedSubject } from './resolve.js';

export function validationDir(id: string) {
  return path.join(config.dataDir, 'validations', id);
}

export function loadParsed(id: string): ParsedSheet[] {
  const file = path.join(validationDir(id), 'parsed.json');
  if (!fs.existsSync(file)) throw Object.assign(new Error('The uploaded file for this validation is no longer available. Upload it again.'), { statusCode: 410 });
  return JSON.parse(fs.readFileSync(file, 'utf8')) as ParsedSheet[];
}

type Flag = { id: string; label: string; column?: string };
type FlagSpec = { flags: Flag[]; main?: string; none: string };

const FLAG_SPECS: Record<string, FlagSpec> = {
  object_permissions: {
    flags: [
      { id: 'read', label: 'Read', column: 'permissions_read' },
      { id: 'create', label: 'Create', column: 'permissions_create' },
      { id: 'edit', label: 'Edit', column: 'permissions_edit' },
      { id: 'delete', label: 'Delete', column: 'permissions_delete' },
      { id: 'view_all', label: 'View All', column: 'permissions_view_all' },
      { id: 'modify_all', label: 'Modify All', column: 'permissions_modify_all' },
    ],
    none: 'No access',
  },
  field_permissions: {
    flags: [
      { id: 'read', label: 'Read', column: 'permissions_read' },
      { id: 'edit', label: 'Edit', column: 'permissions_edit' },
    ],
    none: 'No access',
  },
  system_permissions: { flags: [{ id: 'granted', label: 'Granted' }], main: 'granted', none: 'Not granted' },
  setup_access: { flags: [{ id: 'enabled', label: 'Enabled' }], main: 'enabled', none: 'Not enabled' },
  record_types: {
    flags: [
      { id: 'visible', label: 'Visible' },
      { id: 'default', label: 'Default' },
    ],
    main: 'visible',
    none: 'Not visible',
  },
  assignments: { flags: [{ id: 'assigned', label: 'Assigned' }], main: 'assigned', none: 'Not assigned' },
  public_groups: { flags: [{ id: 'member', label: 'Member' }], main: 'member', none: 'Not a member' },
  user_role: { flags: [{ id: 'has_role', label: 'Has role' }], main: 'has_role', none: 'Different role' },
  user_profile: { flags: [{ id: 'has_profile', label: 'Has profile' }], main: 'has_profile', none: 'Different profile' },
};

export function flagSpec(accessType: string) {
  return FLAG_SPECS[accessType];
}

const PEOPLE_TYPES = new Set(['assignments', 'public_groups', 'user_role', 'user_profile']);
const PEOPLE_NOUN: Record<string, string> = { assignments: 'assignment', public_groups: 'membership', user_role: 'role', user_profile: 'profile' };

/** Review reasons are about permission set coverage, which a user's role or profile does not depend on. */
function reviewReasons(accessType: string, subject: ResolvedSubject): string[] {
  return accessType === 'user_role' || accessType === 'user_profile' ? [] : subject.review;
}

/** Org values behind a result row, kept so a sheet copy can be filled cell by cell. */
export type ActualData = {
  /** null: users of a persona or multi-user subject disagree. */
  flags?: Record<string, boolean | null>;
  value?: string;
  /** Item split into the sheet's item fields, for rows appended from the org. */
  parts?: Record<string, string>;
  users?: { having: number; total: number };
};

const TRUE_VALUES = new Set(['true', 'yes', 'y', '1', 'x', '\u2713', '\u2714', 'checked', 'enabled', 'granted', 'visible', 'assigned', 'member', 'on']);
const FALSE_VALUES = new Set(['false', 'no', 'n', '0', '', '-', 'none', 'disabled', 'not granted', 'off', 'unchecked']);

export function parseFlag(v: string): boolean | null {
  const s = v.trim().toLowerCase();
  if (TRUE_VALUES.has(s)) return true;
  if (FALSE_VALUES.has(s)) return false;
  return null;
}

const lower = (s: string) => s.trim().toLowerCase();
const normPerm = (s: string) => lower(s).replace(/[^a-z0-9]/g, '').replace(/^permissions/, '');

const TYPE_ALIASES: Record<string, string> = {
  class: 'apexclass',
  apex: 'apexclass',
  visualforcepage: 'apexpage',
  visualforce: 'apexpage',
  vfpage: 'apexpage',
  page: 'apexpage',
  app: 'tabset',
  application: 'tabset',
  lightningapp: 'tabset',
  permission: 'custompermission',
};
const normType = (s: string) => {
  const t = lower(s).replace(/[^a-z0-9]/g, '');
  return TYPE_ALIASES[t] ?? t;
};
const TYPE_COVERAGE: Record<string, string> = {
  apexclass: 'apex_class_access',
  apexpage: 'visualforce_page_access',
  custompermission: 'custom_permissions',
  tabset: 'application_tab_access',
};

type VisClass = 'on' | 'off' | 'hidden';
function visClass(v: string | null | undefined): VisClass | null {
  const s = lower(v ?? '').replace(/[^a-z]/g, '');
  if (['defaulton', 'visible', 'on', 'true', 'yes', 'shown'].includes(s)) return 'on';
  if (['defaultoff', 'available', 'off'].includes(s)) return 'off';
  if (['hidden', 'none', 'false', 'no', 'notset', ''].includes(s)) return 'hidden';
  return null;
}
const VIS_RANK: Record<VisClass, number> = { on: 2, off: 1, hidden: 0 };
const VIS_LABEL: Record<VisClass | 'any', string> = { on: 'Visible (DefaultOn)', off: 'Available (DefaultOff)', hidden: 'Hidden', any: 'Visible or available' };

type OrgItem = {
  key: string;
  display: string;
  flags: Record<string, boolean>;
  value?: string;
  objectKey?: string;
  typeKey?: string;
  viaGroup?: boolean;
  parts: Record<string, string>;
};
type OrgIndex = { items: Map<string, OrgItem>; alias: Map<string, OrgItem> };

function newIndex(): OrgIndex {
  return { items: new Map(), alias: new Map() };
}

function upsert(ix: OrgIndex, item: OrgItem, aliases: Array<string | null | undefined> = []) {
  const existing = ix.items.get(item.key);
  if (existing) {
    for (const [k, v] of Object.entries(item.flags)) existing.flags[k] = existing.flags[k] || v;
    if (item.value !== undefined) {
      const a = visClass(existing.value);
      const b = visClass(item.value);
      if (!existing.value || (b && (!a || VIS_RANK[b] > VIS_RANK[a]))) existing.value = item.value;
    }
    if (!item.viaGroup) existing.viaGroup = false;
  } else {
    ix.items.set(item.key, item);
  }
  const target = ix.items.get(item.key)!;
  for (const a of [item.key, ...aliases]) {
    if (a && !ix.alias.has(lower(a))) ix.alias.set(lower(a), target);
  }
}

const isTrue = (v: unknown) => String(v ?? '').toUpperCase() === 'TRUE';

function inList(n: number) {
  return Array.from({ length: n }, () => '?').join(',');
}

/** Builds what the org grants a subject (or one user, for assignment and group checks) from the run's rows. */
function buildIndex(runId: string, accessType: string, subject: ResolvedSubject, userId?: string): OrgIndex {
  const ix = newIndex();
  const db = getDb();
  const ps = subject.psIds;
  const psIn = inList(ps.length);
  switch (accessType) {
    case 'object_permissions': {
      if (!ps.length) break;
      const spec = FLAG_SPECS.object_permissions.flags;
      const rows = db.prepare(`SELECT * FROM perm_object WHERE run_id = ? AND permission_set_id IN (${psIn})`).all(runId, ...ps) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const obj = String(r.sobject_type);
        upsert(ix, { key: lower(obj), display: obj, parts: { object: obj }, flags: Object.fromEntries(spec.map((f) => [f.id, isTrue(r[f.column!])])) });
      }
      break;
    }
    case 'field_permissions': {
      if (!ps.length) break;
      const rows = db
        .prepare(`SELECT sobject_type, field, permissions_read, permissions_edit FROM perm_field WHERE run_id = ? AND permission_set_id IN (${psIn})`)
        .all(runId, ...ps) as Array<{ sobject_type: string; field: string; permissions_read: string; permissions_edit: string }>;
      for (const r of rows) {
        const full = r.field.includes('.') ? r.field : `${r.sobject_type}.${r.field}`;
        upsert(ix, {
          key: lower(full),
          display: full,
          objectKey: lower(full.split('.')[0]),
          parts: { object: full.split('.')[0], field: full },
          flags: { read: isTrue(r.permissions_read), edit: isTrue(r.permissions_edit) },
        });
      }
      break;
    }
    case 'system_permissions': {
      if (!ps.length) break;
      const rows = db
        .prepare(`SELECT permission_name, granted FROM perm_system WHERE run_id = ? AND permission_set_id IN (${psIn})`)
        .all(runId, ...ps) as Array<{ permission_name: string; granted: string }>;
      for (const r of rows) {
        upsert(ix, { key: normPerm(r.permission_name), display: r.permission_name, parts: { permission: r.permission_name }, flags: { granted: isTrue(r.granted) } });
      }
      break;
    }
    case 'tab_settings': {
      if (!ps.length) break;
      const rows = db
        .prepare(`SELECT tab_name, visibility FROM perm_tab WHERE run_id = ? AND parent_id IN (${psIn})`)
        .all(runId, ...ps) as Array<{ tab_name: string; visibility: string | null }>;
      for (const r of rows) upsert(ix, { key: lower(r.tab_name), display: r.tab_name, parts: { tab: r.tab_name }, flags: {}, value: r.visibility ?? '' });
      break;
    }
    case 'setup_access': {
      if (!ps.length) break;
      const rows = db
        .prepare(`SELECT setup_entity_type, setup_entity_name, setup_entity_id FROM perm_setup_entity WHERE run_id = ? AND parent_id IN (${psIn})`)
        .all(runId, ...ps) as Array<{ setup_entity_type: string | null; setup_entity_name: string | null; setup_entity_id: string | null }>;
      for (const r of rows) {
        const name = r.setup_entity_name ?? r.setup_entity_id ?? '';
        const type = normType(r.setup_entity_type ?? '');
        const parts = { entity_type: r.setup_entity_type ?? '', entity_name: name };
        upsert(ix, { key: `${type}:${lower(name)}`, display: `${r.setup_entity_type ?? 'Unknown'}: ${name}`, typeKey: type, parts, flags: { enabled: true } }, [
          lower(name),
        ]);
      }
      break;
    }
    case 'record_types': {
      const profiles = subject.holders.filter((h) => h.kind === 'Profile').map((h) => lower(h.name));
      const sets = subject.holders.filter((h) => h.kind === 'PermissionSet').map((h) => lower(h.name));
      if (!profiles.length && !sets.length) break;
      const rows = db
        .prepare(
          `SELECT sobject_type, developer_name, visible, is_default FROM perm_record_type WHERE run_id = ?
           AND ((source_kind = 'Profile' AND lower(parent_name) IN (${inList(profiles.length) || "''"}))
             OR (source_kind = 'PermissionSet' AND lower(parent_name) IN (${inList(sets.length) || "''"})))`,
        )
        .all(runId, ...profiles, ...sets) as Array<{ sobject_type: string; developer_name: string; visible: string; is_default: string }>;
      for (const r of rows) {
        const full = `${r.sobject_type}.${r.developer_name}`;
        upsert(ix, {
          key: lower(full),
          display: full,
          objectKey: lower(r.sobject_type),
          parts: { object: r.sobject_type, record_type: full },
          flags: { visible: isTrue(r.visible), default: isTrue(r.is_default) },
        });
      }
      break;
    }
    case 'assignments': {
      if (!userId) break;
      const rows = db
        .prepare(
          `SELECT a.permission_set_name, ps.label, a.permission_set_group_id, g.developer_name AS gdev, g.master_label AS glabel
           FROM sf_ps_assignments a
           LEFT JOIN sf_permission_sets ps ON ps.run_id = a.run_id AND ps.id = a.permission_set_id
           LEFT JOIN sf_psg g ON g.run_id = a.run_id AND g.id = a.permission_set_group_id
           WHERE a.run_id = ? AND a.assignee_id = ? AND COALESCE(a.is_profile, 0) = 0`,
        )
        .all(runId, userId) as Array<{ permission_set_name: string | null; label: string | null; permission_set_group_id: string | null; gdev: string | null; glabel: string | null }>;
      for (const r of rows) {
        if (r.permission_set_group_id) {
          const g = r.gdev ?? r.permission_set_group_id;
          upsert(ix, { key: `psg:${lower(g)}`, display: `Group: ${g}`, parts: { permission_set: g }, flags: { assigned: true } }, [r.gdev, r.glabel]);
          const comps = db
            .prepare(
              `SELECT c.permission_set_name, ps.label FROM sf_psg_components c
               LEFT JOIN sf_permission_sets ps ON ps.run_id = c.run_id AND ps.id = c.permission_set_id
               WHERE c.run_id = ? AND c.permission_set_group_id = ? AND COALESCE(c.is_muting, 0) = 0`,
            )
            .all(runId, r.permission_set_group_id) as Array<{ permission_set_name: string | null; label: string | null }>;
          for (const c of comps) {
            if (!c.permission_set_name) continue;
            upsert(
              ix,
              {
                key: lower(c.permission_set_name),
                display: `${c.permission_set_name} (through group ${g})`,
                parts: { permission_set: c.permission_set_name },
                flags: { assigned: true },
                viaGroup: true,
              },
              [c.label],
            );
          }
        } else if (r.permission_set_name) {
          upsert(ix, { key: lower(r.permission_set_name), display: r.permission_set_name, parts: { permission_set: r.permission_set_name }, flags: { assigned: true } }, [r.label]);
        }
      }
      break;
    }
    case 'public_groups': {
      if (!userId) break;
      const rows = db
        .prepare('SELECT group_name, group_developer_name FROM user_public_groups WHERE run_id = ? AND user_id = ?')
        .all(runId, userId) as Array<{ group_name: string | null; group_developer_name: string | null }>;
      for (const r of rows) {
        const id = r.group_developer_name ?? r.group_name ?? '';
        upsert(ix, { key: lower(id), display: r.group_name ?? id, parts: { group: r.group_name ?? id }, flags: { member: true } }, [r.group_name, r.group_developer_name]);
      }
      break;
    }
    case 'user_role':
    case 'user_profile': {
      if (!userId) break;
      const u = db
        .prepare(
          `SELECT u.role_name, u.profile_name, r.developer_name AS role_dev, r.name AS role_label FROM sf_users u
           LEFT JOIN sf_roles r ON r.run_id = u.run_id AND r.id = u.user_role_id WHERE u.run_id = ? AND u.id = ?`,
        )
        .get(runId, userId) as { role_name: string | null; profile_name: string | null; role_dev: string | null; role_label: string | null } | undefined;
      if (accessType === 'user_role') {
        const role = u?.role_name ?? u?.role_label;
        if (role) upsert(ix, { key: lower(role), display: role, parts: { role }, flags: { has_role: true } }, [u?.role_dev, u?.role_label]);
      } else if (u?.profile_name) {
        upsert(ix, { key: lower(u.profile_name), display: u.profile_name, parts: { profile: u.profile_name }, flags: { has_profile: true } });
      }
      break;
    }
  }
  return ix;
}

function notRetrieved(runId: string, categories: string[]): string | null {
  const rows = getDb()
    .prepare(`SELECT category, status FROM category_coverage WHERE run_id = ? AND category IN (${inList(categories.length)})`)
    .all(runId, ...categories) as Array<{ category: string; status: string | null }>;
  if (rows.some((r) => r.status !== 'Failed')) return null;
  return rows.length ? 'retrieval failed in this run' : 'not extracted in this run';
}

type Expected = { key: string; display: string; objectKey?: string; typeKey?: string; flags: Record<string, boolean>; vis?: VisClass | 'any' };

type RowOut = {
  sheet: string;
  row: number | null;
  subjectType: string;
  subject: string;
  accessType: string;
  item: string;
  expected: string;
  actual: string;
  result: ValidationResult;
  explanation: string;
  data?: ActualData;
};

function fmtFlags(spec: FlagSpec, values: Record<string, boolean>, ids: string[]) {
  const on = spec.flags.filter((f) => ids.includes(f.id) && values[f.id]).map((f) => f.label);
  return on.length ? on.join(', ') : spec.none;
}

const yesNo = (b: boolean) => (b ? 'Yes' : 'No');

type ExtraGroup = {
  sheet: string;
  def: AccessTypeDef;
  subject: ResolvedSubject;
  covered: Set<string>;
  objects: Set<string>;
  types: Set<string>;
};

export type ValidationSummary = {
  total: number;
  byResult: Record<string, number>;
  byAccessType: Array<{ accessType: string; label: string; counts: Record<string, number> }>;
};

export function summarize(validationId: string): ValidationSummary {
  const rows = getDb()
    .prepare('SELECT access_type, result, COUNT(*) AS n FROM validation_rows WHERE validation_id = ? GROUP BY access_type, result')
    .all(validationId) as Array<{ access_type: string; result: string; n: number }>;
  const byResult: Record<string, number> = {};
  const byType = new Map<string, Record<string, number>>();
  let total = 0;
  for (const r of rows) {
    total += r.n;
    byResult[r.result] = (byResult[r.result] ?? 0) + r.n;
    const c = byType.get(r.access_type) ?? {};
    c[r.result] = r.n;
    byType.set(r.access_type, c);
  }
  return {
    total,
    byResult,
    byAccessType: ACCESS_TYPES.filter((a) => byType.has(a.id)).map((a) => ({ accessType: a.id, label: a.label, counts: byType.get(a.id)! })),
  };
}

/**
 * Checks every included sheet row against the run's extracted data and stores one result per row, plus
 * "Extra in org" rows for access the sheet does not list. Read-only toward Salesforce: it only reads local rows.
 */
export function runValidationCheck(validationId: string, body: ValidationCheckBody) {
  const db = getDb();
  const v = db.prepare('SELECT id, run_id FROM validations WHERE id = ?').get(validationId) as { id: string; run_id: string } | undefined;
  if (!v) throw Object.assign(new Error('Validation not found'), { statusCode: 404 });
  const runId = v.run_id;
  const parsed = loadParsed(validationId);
  const byName = new Map(parsed.map((s) => [s.name, s]));

  const included = body.sheets.filter((s) => s.include);
  if (!included.length) throw Object.assign(new Error('Include at least one sheet to check.'), { statusCode: 400 });
  const problems: string[] = [];
  for (const cfg of included) {
    const sheet = byName.get(cfg.sheetName);
    const def = accessTypeDef(cfg.accessType);
    if (!sheet) problems.push(`Sheet "${cfg.sheetName}" is not in the uploaded file`);
    else if (!def) problems.push(`${cfg.sheetName}: unknown access type ${cfg.accessType}`);
    else problems.push(...mappingProblems(def, cfg, sheet.headers).map((p) => `${cfg.sheetName}: ${p}`));
  }
  if (problems.length) throw Object.assign(new Error(problems.join('. ')), { statusCode: 400 });

  const resolver = new SubjectResolver(runId);
  const scope = getRunScope(runId);
  const persona = personaFromRunId(runId);
  const sawPersona = new Set<string>();
  const skippedOtherPersona = new Set<string>();
  const scopeObjects = scope?.objects ? new Set(scope.objects.map(lower)) : null;
  const indexCache = new Map<string, OrgIndex>();
  const indexFor = (accessType: string, subject: ResolvedSubject, userId?: string) => {
    const k = `${accessType}|${subject.type}:${lower(subject.input)}|${userId ?? ''}`;
    let ix = indexCache.get(k);
    if (!ix) {
      ix = buildIndex(runId, accessType, subject, userId);
      indexCache.set(k, ix);
    }
    return ix;
  };
  const coverageCache = new Map<string, string | null>();
  const coverageGap = (cats: string[]) => {
    const k = cats.join(',');
    if (!coverageCache.has(k)) coverageCache.set(k, notRetrieved(runId, cats));
    return coverageCache.get(k)!;
  };

  const out: RowOut[] = [];
  const groups = new Map<string, ExtraGroup>();

  for (const cfg of included) {
    const sheet = byName.get(cfg.sheetName)!;
    const def = accessTypeDef(cfg.accessType)!;
    const spec = FLAG_SPECS[def.id];
    const col = (field: string) => {
      const header = cfg.mapping[field];
      return header ? sheet.headers.indexOf(header) : -1;
    };
    const cols = Object.fromEntries(def.fields.map((f) => [f.id, col(f.id)]));
    const cell = (cells: string[], field: string) => (cols[field] >= 0 ? (cells[cols[field]] ?? '').trim() : '');

    for (const { n, cells } of sheet.rows) {
      const subjectInput = cell(cells, 'subject');
      const base = { sheet: sheet.name, row: n, accessType: def.id };
      let subjectType: SubjectType | null = cfg.subjectType === 'column' ? parseSubjectType(cell(cells, 'subject_type')) : cfg.subjectType;
      const review = (item: string, explanation: string, subjectLabel = subjectInput) =>
        out.push({ ...base, subjectType: subjectType ?? cell(cells, 'subject_type'), subject: subjectLabel, item, expected: '', actual: '', result: 'Needs review', explanation });

      if (!subjectInput) {
        review('', 'The subject cell is empty.');
        continue;
      }
      if (!subjectType) {
        review('', `Unknown subject type "${cell(cells, 'subject_type')}". Use Profile, Permission set, User, or Persona.`);
        continue;
      }
      if (!def.subjects.includes(subjectType)) {
        review('', `${def.label} cannot be checked for a ${subjectType.replace('_', ' ')}.`);
        continue;
      }
      if (persona && subjectType === 'persona') {
        if (subjectsMatchPersona(subjectInput, persona)) sawPersona.add(sheet.name);
        else {
          skippedOtherPersona.add(sheet.name);
          continue;
        }
      }

      // Expected item and values from the row.
      let exp: Expected;
      const badFlags: string[] = [];
      const expFlags: Record<string, boolean> = {};
      if (spec) {
        for (const f of spec.flags) {
          if (cols[f.id] >= 0) {
            const raw = cell(cells, f.id);
            const b = parseFlag(raw);
            if (b === null) badFlags.push(`${f.label} "${raw}"`);
            else expFlags[f.id] = b;
          } else if (f.id === spec.main) {
            expFlags[f.id] = true;
          }
        }
      }
      if (def.id === 'object_permissions') {
        const obj = cell(cells, 'object');
        exp = { key: lower(obj), display: obj, objectKey: lower(obj), flags: expFlags };
      } else if (def.id === 'field_permissions') {
        const f = cell(cells, 'field');
        const o = cell(cells, 'object');
        if (f && !f.includes('.') && !o) {
          review(f, 'Give the field as Object.Field, or map the Object column.');
          continue;
        }
        const full = f.includes('.') ? f : `${o}.${f}`;
        exp = { key: lower(full), display: full, objectKey: lower(full.split('.')[0]), flags: expFlags };
      } else if (def.id === 'system_permissions') {
        const p = cell(cells, 'permission');
        exp = { key: normPerm(p), display: p, flags: expFlags };
      } else if (def.id === 'tab_settings') {
        const t = cell(cells, 'tab');
        const raw = cell(cells, 'visibility');
        const vis = cols.visibility >= 0 ? visClass(raw) : 'any';
        if (vis === null) badFlags.push(`Visibility "${raw}"`);
        exp = { key: lower(t), display: t, flags: {}, vis: vis ?? 'any' };
      } else if (def.id === 'setup_access') {
        const name = cell(cells, 'entity_name');
        const type = cell(cells, 'entity_type');
        const tk = type ? normType(type) : undefined;
        exp = { key: tk ? `${tk}:${lower(name)}` : lower(name), display: type ? `${type}: ${name}` : name, typeKey: tk, flags: expFlags };
      } else if (def.id === 'record_types') {
        const rt = cell(cells, 'record_type');
        const o = cell(cells, 'object');
        if (rt && !rt.includes('.') && !o) {
          review(rt, 'Give the record type as Object.DeveloperName, or map the Object column.');
          continue;
        }
        const full = rt.includes('.') ? rt : `${o}.${rt}`;
        exp = { key: lower(full), display: full, objectKey: lower(full.split('.')[0]), flags: expFlags };
      } else if (def.id === 'assignments') {
        const p = cell(cells, 'permission_set');
        exp = { key: lower(p), display: p, flags: expFlags };
      } else if (def.id === 'user_role' || def.id === 'user_profile') {
        const v = cell(cells, def.id === 'user_role' ? 'role' : 'profile');
        exp = { key: lower(v), display: v, flags: expFlags };
      } else {
        const g = cell(cells, 'group');
        exp = { key: lower(g), display: g, flags: expFlags };
      }
      if (!exp.display.replace(/\./g, '').trim()) {
        review('', 'The item cell is empty.');
        continue;
      }
      if (badFlags.length) {
        review(exp.display, `Unrecognized value(s): ${badFlags.join(', ')}. Use TRUE/FALSE, Yes/No, Y/N, 1/0, or x/blank.`);
        continue;
      }

      const flagIds = Object.keys(exp.flags);
      const expectedText = def.id === 'tab_settings' ? VIS_LABEL[exp.vis ?? 'any'] : fmtFlags(spec, exp.flags, flagIds);
      const push = (result: ValidationResult, actual: string, explanation: string, data?: ActualData) =>
        out.push({ ...base, subjectType, subject: subjectInput, item: exp.display, expected: expectedText, actual, result, explanation, data });

      const subject = resolver.resolve(subjectType, subjectInput);
      if (!subject.found) {
        push(
          'Subject not found',
          '',
          `No ${subjectType.replace('_', ' ')} named "${subjectInput}" in this run. Scoped runs only include the selected users and their profiles and permission sets.`,
        );
        continue;
      }
      const cats = def.id === 'setup_access' && exp.typeKey && TYPE_COVERAGE[exp.typeKey] ? [TYPE_COVERAGE[exp.typeKey]] : def.coverage;
      const gap = cats.length ? coverageGap(cats) : null;
      if (gap) {
        push('Not in this run', '', `${def.label} were ${gap}. Missing data is not treated as missing access.`);
        continue;
      }
      if (subject.notInRun) {
        push('Not in this run', '', subject.notInRun);
        continue;
      }
      if (scopeObjects && exp.objectKey && !scopeObjects.has(exp.objectKey)) {
        push('Not in this run', '', `${exp.display.split('.')[0]} is outside the app scope of this run.`);
        continue;
      }

      const groupKey = `${def.id}|${subjectType}|${[...subject.psIds].sort().join(',')}|${[...subject.userIds].sort().join(',')}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = { sheet: sheet.name, def, subject, covered: new Set(), objects: new Set(), types: new Set() };
        groups.set(groupKey, group);
      }
      group.covered.add(exp.key);
      if (exp.objectKey) group.objects.add(exp.objectKey);
      if (exp.typeKey) group.types.add(exp.typeKey);

      let result: ValidationResult;
      let actual: string;
      let explanation: string;
      let data: ActualData;

      if (PEOPLE_TYPES.has(def.id)) {
        const users = subject.userIds;
        const flag = spec.main!;
        const want = exp.flags[flag];
        const having: string[] = [];
        const lacking: string[] = [];
        for (const u of users) {
          const hit = indexFor(def.id, subject, u).alias.get(exp.key);
          if (hit) group.covered.add(hit.key);
          (hit ? having : lacking).push(u);
        }
        const names = (ids: string[]) =>
          ids
            .slice(0, 5)
            .map((id) => (getDb().prepare('SELECT username FROM sf_users WHERE run_id = ? AND id = ?').get(runId, id) as { username?: string } | undefined)?.username ?? id)
            .join(', ') + (ids.length > 5 ? ` and ${ids.length - 5} more` : '');
        const label = spec.flags[0].label.toLowerCase();
        actual = users.length <= 1 ? (having.length ? spec.flags[0].label : spec.none) : `${spec.flags[0].label} for ${having.length} of ${users.length} users`;
        data = {
          flags: { [flag]: users.length && !lacking.length ? true : !having.length ? false : null },
          users: { having: having.length, total: users.length },
        };
        if (!users.length) {
          result = 'Needs review';
          explanation = 'No users were found for this subject in the run.';
        } else if (want ? lacking.length === 0 : having.length === 0) {
          result = 'Match';
          explanation = 'The org agrees with the sheet.';
        } else if (want && having.length === 0) {
          result = 'Missing in org';
          explanation = `Expected ${label}, but no matching ${PEOPLE_NOUN[def.id]} was found.`;
        } else if (want) {
          result = 'Mismatch';
          explanation = `Not ${label} for: ${names(lacking)}.`;
        } else {
          result = 'Mismatch';
          explanation = `Expected not ${label}, but ${label} for: ${names(having)}.`;
        }
      } else {
        const hit = indexFor(def.id, subject).alias.get(exp.key);
        if (hit) group.covered.add(hit.key);
        data = { flags: Object.fromEntries(spec?.flags.map((f) => [f.id, Boolean(hit?.flags[f.id])]) ?? []), value: hit?.value ?? '' };
        if (def.id === 'tab_settings') {
          const a = hit ? visClass(hit.value) : null;
          actual = hit ? String(hit.value || 'Not set') : 'Not set';
          const e = exp.vis ?? 'any';
          const visibleish = a === 'on' || a === 'off';
          if (e === 'any') result = visibleish ? 'Match' : 'Missing in org';
          else if (e === 'hidden') result = visibleish ? 'Mismatch' : 'Match';
          else result = a === e ? 'Match' : visibleish ? 'Mismatch' : 'Missing in org';
          explanation =
            result === 'Match'
              ? 'The org agrees with the sheet.'
              : result === 'Missing in org'
                ? 'Expected the tab to be visible or available, but no tab setting grants it.'
                : `Expected ${VIS_LABEL[e]}, org has ${actual}.`;
        } else {
          const actualFlags = Object.fromEntries(flagIds.map((id) => [id, Boolean(hit?.flags[id])]));
          actual = fmtFlags(spec, actualFlags, flagIds);
          const diffs = spec.flags.filter((f) => flagIds.includes(f.id) && exp.flags[f.id] !== actualFlags[f.id]);
          const anyActual = flagIds.some((id) => actualFlags[id]);
          if (!diffs.length) {
            result = 'Match';
            explanation = 'The org agrees with the sheet.';
          } else if (!anyActual) {
            result = 'Missing in org';
            explanation = hit
              ? `Expected ${expectedText}, but the org grants none of it.`
              : `Expected ${expectedText}, but no ${def.label.toLowerCase()} row grants it to this ${subjectType.replace('_', ' ')}.`;
          } else {
            result = 'Mismatch';
            explanation = diffs.map((f) => `${f.label}: expected ${yesNo(exp.flags[f.id])}, org ${yesNo(actualFlags[f.id])}`).join('; ');
          }
        }
      }
      const reasons = reviewReasons(def.id, subject);
      if (reasons.length) {
        // Personas still write back Match / Unmatch / Missing like profiles and permission sets.
        if (result !== 'Match' && subjectType !== 'persona') result = 'Needs review';
        explanation = `${explanation} ${reasons.join(' ')}`;
      }
      if (subject.note) explanation = `${explanation} ${subject.note}`;
      push(result, actual, explanation, data);
    }
    if (persona && (cfg.subjectType === 'persona' || cfg.subjectType === 'column') && !sawPersona.has(sheet.name) && (cfg.subjectType === 'persona' || skippedOtherPersona.has(sheet.name))) {
      out.push({
        sheet: sheet.name,
        row: null,
        subjectType: 'persona',
        subject: persona,
        accessType: def.id,
        item: '',
        expected: '',
        actual: '',
        result: 'Subject not found',
        explanation: `This run is for persona "${persona}", which was not found on this tab. Other persona rows were not checked.`,
      });
    }
  }

  // Access the org grants that the sheet does not list, limited to what each subject's rows cover.
  for (const g of groups.values()) {
    const spec = FLAG_SPECS[g.def.id];
    const items = new Map<string, { item: OrgItem; users: number }>();
    const indexes = PEOPLE_TYPES.has(g.def.id) ? g.subject.userIds.map((u) => indexFor(g.def.id, g.subject, u)) : [indexFor(g.def.id, g.subject)];
    for (const ix of indexes) {
      for (const item of ix.items.values()) {
        if (g.covered.has(item.key)) continue;
        const granted =
          g.def.id === 'tab_settings'
            ? ['on', 'off'].includes(visClass(item.value) ?? '')
            : g.def.id === 'assignments'
              ? !item.viaGroup
              : Object.values(item.flags).some(Boolean);
        if (!granted) continue;
        if ((g.def.id === 'field_permissions' || g.def.id === 'record_types') && !g.objects.has(item.objectKey ?? '')) continue;
        if (g.def.id === 'setup_access' && g.types.size && !g.types.has(item.typeKey ?? '')) continue;
        const prev = items.get(item.key);
        items.set(item.key, { item, users: (prev?.users ?? 0) + 1 });
      }
    }
    const review = reviewReasons(g.def.id, g.subject);
    for (const { item, users } of items.values()) {
      const actual =
        g.def.id === 'tab_settings'
          ? String(item.value)
          : PEOPLE_TYPES.has(g.def.id) && indexes.length > 1
            ? `${spec.flags[0].label} for ${users} of ${indexes.length} users`
            : fmtFlags(spec, item.flags, spec.flags.map((f) => f.id));
      const scopeNote =
        g.def.id === 'field_permissions' || g.def.id === 'record_types'
          ? ' Only objects that appear in the sheet for this subject are checked for extra access.'
          : '';
      out.push({
        sheet: g.sheet,
        row: null,
        subjectType: g.subject.type,
        subject: g.subject.input,
        accessType: g.def.id,
        item: item.display,
        expected: 'Not listed',
        actual,
        result: review.length && g.subject.type !== 'persona' ? 'Needs review' : 'Extra in org',
        explanation: `The org grants this, but the sheet does not list it for this ${g.subject.type.replace('_', ' ')}.${scopeNote}${review.length ? ` ${review.join(' ')}` : ''}`,
        data: {
          flags: PEOPLE_TYPES.has(g.def.id) ? { [spec.main!]: users === indexes.length ? true : null } : { ...item.flags },
          value: item.value,
          parts: item.parts,
          ...(PEOPLE_TYPES.has(g.def.id) ? { users: { having: users, total: indexes.length } } : {}),
        },
      });
    }
  }

  const ins = db.prepare(
    `INSERT INTO validation_rows(validation_id, seq, source_sheet, source_row, subject_type, subject, access_type, item, expected, actual, result, explanation, actual_json)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  db.transaction(() => {
    db.prepare('DELETE FROM validation_rows WHERE validation_id = ?').run(validationId);
    out.forEach((r, i) =>
      ins.run(
        validationId,
        i + 1,
        r.sheet,
        r.row,
        r.subjectType,
        r.subject,
        r.accessType,
        r.item,
        r.expected,
        r.actual,
        r.result,
        r.explanation,
        r.data ? JSON.stringify(r.data) : null,
      ),
    );
    const summary = summarize(validationId);
    db.prepare('UPDATE validations SET status = ?, name = COALESCE(?, name), mapping_json = ?, summary_json = ?, checked_at = ? WHERE id = ?').run(
      'Completed',
      body.name?.trim() || null,
      JSON.stringify(body.sheets),
      JSON.stringify(summary),
      nowIso(),
      validationId,
    );
  })();
  return summarize(validationId);
}
