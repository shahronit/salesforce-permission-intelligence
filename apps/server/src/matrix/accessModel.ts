import type { BlockSubjectType } from '@spi/shared';
import { getDb } from '../db/client.js';
import { getRunScope } from '../jobs/scope.js';
import { SubjectResolver, type Holder } from '../validation/resolve.js';

export const OBJECT_FLAGS = ['create', 'read', 'edit', 'delete', 'view_all', 'modify_all'] as const;
export type ObjectFlag = (typeof OBJECT_FLAGS)[number];
export type ObjectFlags = Record<ObjectFlag, boolean>;
/** Object-level summary of field access: R/W when any field is editable, R when fields are only readable. */
export type FlsCode = 'R/W' | 'R' | '';

/** One subject's effective access: the union of the permission sets it holds. */
export type SubjectAccess = {
  objects: Map<string, ObjectFlags>;
  fields: Map<string, { read: boolean; edit: boolean }>;
  /** Visible record types per object (lowercase developer names). */
  recordTypes: Map<string, Set<string>>;
};

/** A cell value for one subject: true/false, or 'some' when only some of a role's users have it. */
export type Tri = boolean | 'some';
export type CellAccess = Record<ObjectFlag, Tri> & { fls: FlsCode | 'some' | null };

export type RecordTypeInfo = { developerName: string; label: string };
export type MatrixRow = { object: string; recordType: RecordTypeInfo | null; label: string; api: string };

export type ResolvedBlockSubject = {
  type: BlockSubjectType;
  input: string;
  found: boolean;
  /** Why the subject cannot be checked in this run, when it was found but has nothing to compare. */
  notInRun: string | null;
  review: string[];
  /** One entry for most subjects; one per user for roles, so cells can say all, some, or none. */
  members: SubjectAccess[];
  /** Profiles and permission sets the subject draws its access from. */
  holders: Holder[];
};

const lower = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
const isTrue = (v: unknown) => v === 1 || v === true || String(v).toUpperCase() === 'TRUE';
const EMPTY_FLAGS = (): ObjectFlags => ({ create: false, read: false, edit: false, delete: false, view_all: false, modify_all: false });

/**
 * Read-only view of a run's object, field and record type permissions, shaped for the security matrix
 * workbook and the block-layout sync. Works only on the run's local rows; never calls Salesforce.
 */
export class AccessModel {
  readonly hasFls: boolean;
  readonly hasObjects: boolean;
  private scopeObjects: Set<string> | null;
  private labels = new Map<string, string>();
  private resolver: SubjectResolver;
  private objectsByPs = new Map<string, Map<string, ObjectFlags>>();
  private fieldsByPs = new Map<string, Map<string, { read: boolean; edit: boolean }>>();
  private rtByHolder = new Map<string, Map<string, Set<string>>>();
  private rtInfo = new Map<string, Map<string, RecordTypeInfo>>();
  private objectNames = new Map<string, string>();
  private cache = new Map<string, ResolvedBlockSubject>();

  constructor(readonly runId: string) {
    const db = getDb();
    this.resolver = new SubjectResolver(runId);
    const run = db.prepare('SELECT config_json FROM runs WHERE id = ?').get(runId) as { config_json: string | null } | undefined;
    const categories = (() => {
      try {
        return (JSON.parse(run?.config_json ?? '{}') as { categories?: string[] }).categories ?? [];
      } catch {
        return [];
      }
    })();
    this.hasFls = categories.includes('field_level_security');
    this.hasObjects = categories.includes('object_permissions');
    const scopeObjects = getRunScope(runId)?.objects;
    this.scopeObjects = scopeObjects ? new Set(scopeObjects.map(lower)) : null;
    for (const o of db.prepare('SELECT qualified_api_name AS api, label FROM sharing_owd WHERE run_id = ? AND qualified_api_name IS NOT NULL').all(runId) as Array<{
      api: string;
      label: string | null;
    }>) {
      this.objectNames.set(lower(o.api), o.api);
      if (o.label) this.labels.set(o.api, o.label);
    }

    const objRows = db
      .prepare(
        `SELECT permission_set_id AS ps, sobject_type AS obj, permissions_create AS c, permissions_read AS r, permissions_edit AS e,
                permissions_delete AS d, permissions_view_all AS va, permissions_modify_all AS ma
         FROM perm_object WHERE run_id = ? AND sobject_type IS NOT NULL`,
      )
      .all(runId) as Array<{ ps: string; obj: string; c: unknown; r: unknown; e: unknown; d: unknown; va: unknown; ma: unknown }>;
    for (const row of objRows) {
      this.objectNames.set(lower(row.obj), row.obj);
      const m = this.objectsByPs.get(row.ps) ?? new Map<string, ObjectFlags>();
      const f = m.get(row.obj) ?? EMPTY_FLAGS();
      f.create ||= isTrue(row.c);
      f.read ||= isTrue(row.r);
      f.edit ||= isTrue(row.e);
      f.delete ||= isTrue(row.d);
      f.view_all ||= isTrue(row.va);
      f.modify_all ||= isTrue(row.ma);
      m.set(row.obj, f);
      this.objectsByPs.set(row.ps, m);
    }

    const fieldRows = db
      .prepare(
        `SELECT permission_set_id AS ps, sobject_type AS obj,
                MAX(CASE WHEN upper(permissions_read) = 'TRUE' OR permissions_read = 1 THEN 1 ELSE 0 END) AS r,
                MAX(CASE WHEN upper(permissions_edit) = 'TRUE' OR permissions_edit = 1 THEN 1 ELSE 0 END) AS e
         FROM perm_field WHERE run_id = ? AND sobject_type IS NOT NULL GROUP BY permission_set_id, sobject_type`,
      )
      .all(runId) as Array<{ ps: string; obj: string; r: number; e: number }>;
    for (const row of fieldRows) {
      const m = this.fieldsByPs.get(row.ps) ?? new Map<string, { read: boolean; edit: boolean }>();
      m.set(row.obj, { read: row.r === 1 || row.e === 1, edit: row.e === 1 });
      this.fieldsByPs.set(row.ps, m);
    }

    const rtRows = db
      .prepare(
        `SELECT source_kind, parent_name, sobject_type, developer_name, record_type_label, visible
         FROM perm_record_type WHERE run_id = ? AND sobject_type IS NOT NULL AND developer_name IS NOT NULL`,
      )
      .all(runId) as Array<{ source_kind: string; parent_name: string | null; sobject_type: string; developer_name: string; record_type_label: string | null; visible: unknown }>;
    for (const row of rtRows) {
      if (lower(row.developer_name) === 'master') continue;
      const info = this.rtInfo.get(row.sobject_type) ?? new Map<string, RecordTypeInfo>();
      if (!info.has(lower(row.developer_name))) info.set(lower(row.developer_name), { developerName: row.developer_name, label: row.record_type_label || row.developer_name });
      this.rtInfo.set(row.sobject_type, info);
      this.objectNames.set(lower(row.sobject_type), row.sobject_type);
      if (!isTrue(row.visible)) continue;
      const key = `${row.source_kind}:${lower(row.parent_name)}`;
      const byObj = this.rtByHolder.get(key) ?? new Map<string, Set<string>>();
      const set = byObj.get(row.sobject_type) ?? new Set<string>();
      set.add(lower(row.developer_name));
      byObj.set(row.sobject_type, set);
      this.rtByHolder.set(key, byObj);
    }
  }

  /** Object API name as the run spells it, for any casing; null when the run has no rows for it. */
  objectName(name: string) {
    return this.objectNames.get(lower(name)) ?? null;
  }

  allObjects() {
    return [...new Set(this.objectNames.values())].sort((a, b) => a.localeCompare(b));
  }

  objectLabel(object: string) {
    return this.labels.get(object) ?? null;
  }

  /** Whether the run extracted object permissions for this object, so "no rows" means "no access". */
  covers(object: string) {
    return this.hasObjects && (!this.scopeObjects || this.scopeObjects.has(lower(object)));
  }

  /** Record types known for an object in this run (Master excluded), sorted by label. */
  recordTypes(object: string): RecordTypeInfo[] {
    return [...(this.rtInfo.get(object)?.values() ?? [])].sort((a, b) => a.label.localeCompare(b.label));
  }

  recordType(object: string, name: string): RecordTypeInfo | null {
    const info = this.rtInfo.get(object);
    if (!info) return null;
    return info.get(lower(name)) ?? [...info.values()].find((r) => lower(r.label) === lower(name)) ?? null;
  }

  access(psIds: string[], holders: Holder[]): SubjectAccess {
    const objects = new Map<string, ObjectFlags>();
    const fields = new Map<string, { read: boolean; edit: boolean }>();
    for (const ps of psIds) {
      for (const [obj, f] of this.objectsByPs.get(ps) ?? []) {
        const cur = objects.get(obj) ?? EMPTY_FLAGS();
        for (const k of OBJECT_FLAGS) cur[k] ||= f[k];
        objects.set(obj, cur);
      }
      for (const [obj, f] of this.fieldsByPs.get(ps) ?? []) {
        const cur = fields.get(obj) ?? { read: false, edit: false };
        cur.read ||= f.read;
        cur.edit ||= f.edit;
        fields.set(obj, cur);
      }
    }
    const recordTypes = new Map<string, Set<string>>();
    for (const h of holders) {
      for (const [obj, set] of this.rtByHolder.get(`${h.kind}:${lower(h.name)}`) ?? []) {
        const cur = recordTypes.get(obj) ?? new Set<string>();
        set.forEach((x) => cur.add(x));
        recordTypes.set(obj, cur);
      }
    }
    return { objects, fields, recordTypes };
  }

  resolve(type: BlockSubjectType, input: string): ResolvedBlockSubject {
    const key = `${type}:${lower(input)}`;
    let hit = this.cache.get(key);
    if (!hit) {
      hit = this.build(type, input.trim());
      this.cache.set(key, hit);
    }
    return hit;
  }

  private build(type: BlockSubjectType, input: string): ResolvedBlockSubject {
    const out: ResolvedBlockSubject = { type, input, found: false, notInRun: null, review: [], members: [], holders: [] };
    const db = getDb();
    if (type === 'role') {
      const role = db
        .prepare('SELECT id, name FROM sf_roles WHERE run_id = ? AND (lower(name) = lower(?) OR lower(developer_name) = lower(?)) LIMIT 1')
        .get(this.runId, input, input) as { id: string; name: string } | undefined;
      if (!role) return out;
      out.found = true;
      const users = db.prepare('SELECT id FROM sf_users WHERE run_id = ? AND user_role_id = ?').all(this.runId, role.id) as Array<{ id: string }>;
      if (!users.length) {
        out.notInRun = 'No users in this run hold this role, so there is no access to compare.';
        return out;
      }
      for (const u of users) {
        const s = this.resolver.resolve('user', u.id);
        out.members.push(this.access(s.psIds, s.holders));
        s.review.forEach((r) => !out.review.includes(r) && out.review.push(r));
      }
      return out;
    }
    if (type === 'permission_set_group') {
      const psg = db
        .prepare('SELECT id FROM sf_psg WHERE run_id = ? AND (lower(developer_name) = lower(?) OR lower(master_label) = lower(?)) LIMIT 1')
        .get(this.runId, input, input) as { id: string } | undefined;
      if (!psg) return out;
      const comps = db
        .prepare('SELECT permission_set_id, permission_set_name, is_muting FROM sf_psg_components WHERE run_id = ? AND permission_set_group_id = ?')
        .all(this.runId, psg.id) as Array<{ permission_set_id: string | null; permission_set_name: string | null; is_muting: number | null }>;
      out.found = true;
      const psIds: string[] = [];
      const holders: Holder[] = [];
      for (const c of comps) {
        if (c.is_muting) {
          out.review.push(`Includes muting permission set ${c.permission_set_name ?? c.permission_set_id}; muted permissions are not subtracted.`);
          continue;
        }
        if (c.permission_set_id) psIds.push(c.permission_set_id);
        if (c.permission_set_name) holders.push({ kind: 'PermissionSet', name: c.permission_set_name });
      }
      out.members.push(this.access(psIds, holders));
      out.holders = holders;
      return out;
    }
    const s = this.resolver.resolve(type, input);
    if (type === 'persona' && !s.found) return this.runPersona(input, out);
    out.found = s.found;
    out.notInRun = s.notInRun;
    out.review = [...s.review];
    out.holders = s.holders;
    if (s.found && !s.notInRun) out.members.push(this.access(s.psIds, s.holders));
    return out;
  }

  /** A persona run ("User persona - X") stands for the users it was scoped to, even without Persona Management mappings. */
  private runPersona(input: string, out: ResolvedBlockSubject) {
    const run = getDb().prepare('SELECT name FROM runs WHERE id = ?').get(this.runId) as { name: string | null } | undefined;
    const persona = /^user persona\s*-\s*(.+)$/i.exec(run?.name ?? '')?.[1]?.trim();
    const bare = input.replace(/^user persona\s*-\s*/i, '').trim();
    const userIds = getRunScope(this.runId)?.userIds ?? [];
    if (!persona || lower(persona) !== lower(bare) || !userIds.length) return out;
    const psIds = new Set<string>();
    const holders = new Map<string, Holder>();
    for (const id of userIds) {
      const u = this.resolver.resolve('user', id);
      if (!u.found) continue;
      u.psIds.forEach((p) => psIds.add(p));
      u.holders.forEach((h) => holders.set(`${h.kind}:${lower(h.name)}`, h));
      u.review.forEach((r) => !out.review.includes(r) && out.review.push(r));
    }
    if (!psIds.size) return out;
    out.found = true;
    out.holders = [...holders.values()];
    out.members.push(this.access([...psIds], out.holders));
    out.review.push(`Persona "${persona}" resolved from the ${userIds.length} user(s) this run was scoped to.`);
    return out;
  }
}

/**
 * The cell values for one subject and one matrix row. Record type assignment only controls creating records,
 * so on a record type row Create needs the record type to be assigned; the other rights come from the object.
 */
export function cellAccess(model: AccessModel, members: SubjectAccess[], object: string, recordType: string | null): CellAccess {
  const per = members.map((m) => {
    const rtVisible = !recordType || Boolean(m.recordTypes.get(object)?.has(lower(recordType)));
    const flags = { ...(m.objects.get(object) ?? EMPTY_FLAGS()) };
    flags.create &&= rtVisible;
    const f = flags.read ? m.fields.get(object) : undefined;
    const fls: FlsCode = f?.edit ? 'R/W' : f?.read ? 'R' : '';
    return { flags, fls };
  });
  const tri = (vals: boolean[]): Tri => (vals.length && vals.every(Boolean) ? true : vals.some(Boolean) ? 'some' : false);
  const out = Object.fromEntries(OBJECT_FLAGS.map((k) => [k, tri(per.map((p) => p.flags[k]))])) as Record<ObjectFlag, Tri>;
  let fls: CellAccess['fls'] = null;
  if (model.hasFls) {
    const codes = new Set(per.map((p) => p.fls));
    fls = codes.size === 1 ? [...codes][0] : codes.size ? 'some' : '';
  }
  return { ...out, fls };
}

/** Whether a subject has any object access, so its rows belong on the tab. */
export function grantsAnything(members: SubjectAccess[], object: string) {
  return members.some((m) => {
    const f = m.objects.get(object);
    return f ? OBJECT_FLAGS.some((k) => f[k]) : false;
  });
}

/**
 * Rows for a tab: every object any of the subjects can access, split into one row per record type when the
 * object has record types visible to at least one of them (as in the reference matrix).
 */
export function matrixRows(model: AccessModel, subjects: SubjectAccess[][]): MatrixRow[] {
  const objects = new Set<string>();
  for (const members of subjects) for (const m of members) for (const [obj, f] of m.objects) if (OBJECT_FLAGS.some((k) => f[k])) objects.add(obj);
  const rows: MatrixRow[] = [];
  for (const object of [...objects].sort((a, b) => a.localeCompare(b))) {
    const visible = new Set<string>();
    for (const members of subjects) for (const m of members) m.recordTypes.get(object)?.forEach((x) => visible.add(x));
    const rts = model.recordTypes(object).filter((r) => visible.has(lower(r.developerName)));
    if (!rts.length) {
      rows.push({ object, recordType: null, label: object, api: object });
      continue;
    }
    for (const rt of rts) rows.push({ object, recordType: rt, label: `${object} - ${rt.label}`, api: `${object}.${rt.developerName}` });
  }
  return rows;
}
