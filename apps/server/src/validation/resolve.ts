import type { SubjectType } from '@spi/shared';
import { getDb } from '../db/client.js';
import { getRunScope } from '../jobs/scope.js';

export type Holder = { kind: 'Profile' | 'PermissionSet'; name: string };

export type ResolvedSubject = {
  type: SubjectType;
  input: string;
  found: boolean;
  /** Why rows for this subject cannot be checked in this run, when that is the case. */
  notInRun: string | null;
  /** Permission sets (including profile-owned ones) whose rows make up this subject's access. */
  psIds: string[];
  /** Profile and permission set names, for record type visibility, which is stored by holder name. */
  holders: Holder[];
  userIds: string[];
  /** Reasons the computed access may be incomplete or overstated; non-matching results become Needs review. */
  review: string[];
  /** Informational detail, such as how a persona was resolved. */
  note: string | null;
};

type UserRow = { id: string; username: string | null; name: string | null; profile_id: string | null; profile_name: string | null; title: string | null };

const SUBJECT_ALIASES: Record<string, SubjectType> = {
  profile: 'profile',
  profiles: 'profile',
  permissionset: 'permission_set',
  permissionsets: 'permission_set',
  ps: 'permission_set',
  permissionsetgroup: 'permission_set',
  psg: 'permission_set',
  user: 'user',
  users: 'user',
  username: 'user',
  persona: 'persona',
  personas: 'persona',
};

export function parseSubjectType(value: string): SubjectType | null {
  return SUBJECT_ALIASES[value.toLowerCase().replace(/[^a-z]/g, '')] ?? null;
}

const lower = (s: string) => s.trim().toLowerCase();

export class SubjectResolver {
  private cache = new Map<string, ResolvedSubject>();
  private scopePsIds: Set<string> | null;
  private withRows = new Map<string, boolean>();

  constructor(private runId: string) {
    const scope = getRunScope(runId);
    this.scopePsIds = scope?.psIds ? new Set(scope.psIds) : null;
  }

  resolve(type: SubjectType, input: string): ResolvedSubject {
    const key = `${type}:${lower(input)}`;
    let hit = this.cache.get(key);
    if (!hit) {
      hit = this.build(type, input.trim());
      this.cache.set(key, hit);
    }
    return hit;
  }

  private empty(type: SubjectType, input: string): ResolvedSubject {
    return { type, input, found: false, notInRun: null, psIds: [], holders: [], userIds: [], review: [], note: null };
  }

  private build(type: SubjectType, input: string): ResolvedSubject {
    const out = this.empty(type, input);
    const acc = new Accumulator(this.runId);
    if (type === 'profile') {
      if (!acc.addProfileByName(input)) return out;
    } else if (type === 'permission_set') {
      if (!acc.addPermissionSetOrGroup(input)) return out;
    } else if (type === 'user') {
      const users = this.findUsers(input);
      if (!users.length) return out;
      if (users.length > 1) acc.review.add(`${users.length} users match "${input}"; their access is combined.`);
      for (const u of users) acc.addUser(u);
    } else {
      if (!this.resolvePersona(input, acc, out)) return out;
    }
    out.found = true;
    out.holders = acc.holders;
    out.userIds = [...acc.userIds];
    out.review = [...acc.review];
    if (acc.unlinkedProfiles.size && !acc.psIds.size && type === 'profile') {
      out.notInRun = 'Profile-level permissions were not linked to this profile in this run. Run a new extraction to include them.';
    } else if (acc.unlinkedProfiles.size) {
      out.review.push(`Profile-level permissions were not linked for ${[...acc.unlinkedProfiles].join(', ')} in this run.`);
    }
    const outside = [...acc.psIds].filter((id) => !this.inScope(id));
    out.psIds = [...acc.psIds].filter((id) => this.inScope(id));
    if (outside.length) {
      const msg = `${outside.length} permission set(s) held by this subject were outside the run's scope and were not checked.`;
      if (!out.psIds.length && type !== 'user' && type !== 'persona') out.notInRun = msg;
      else out.review.push(msg);
    }
    return out;
  }

  private inScope(psId: string) {
    if (!this.scopePsIds || this.scopePsIds.has(psId)) return true;
    let has = this.withRows.get(psId);
    if (has === undefined) {
      has = Boolean(
        getDb()
          .prepare(
            `SELECT 1 FROM perm_object WHERE run_id = @run AND permission_set_id = @ps
             UNION ALL SELECT 1 FROM perm_field WHERE run_id = @run AND permission_set_id = @ps
             UNION ALL SELECT 1 FROM perm_system WHERE run_id = @run AND permission_set_id = @ps
             UNION ALL SELECT 1 FROM perm_tab WHERE run_id = @run AND parent_id = @ps
             UNION ALL SELECT 1 FROM perm_setup_entity WHERE run_id = @run AND parent_id = @ps LIMIT 1`,
          )
          .get({ run: this.runId, ps: psId }),
      );
      this.withRows.set(psId, has);
    }
    return has;
  }

  private findUsers(input: string): UserRow[] {
    const db = getDb();
    const cols = 'id, username, name, profile_id, profile_name, title';
    const exact = db
      .prepare(`SELECT ${cols} FROM sf_users WHERE run_id = ? AND (lower(username) = lower(?) OR id = ?)`)
      .all(this.runId, input, input) as UserRow[];
    if (exact.length) return exact;
    return db.prepare(`SELECT ${cols} FROM sf_users WHERE run_id = ? AND lower(name) = lower(?)`).all(this.runId, input) as UserRow[];
  }

  private resolvePersona(input: string, acc: Accumulator, out: ResolvedSubject) {
    const db = getDb();
    const bare = input.replace(/^user persona\s*-\s*/i, '').trim();
    const persona = db
      .prepare('SELECT id, name FROM personas WHERE lower(name) = lower(?) OR lower(name) = lower(?) LIMIT 1')
      .get(input, bare) as { id: string; name: string } | undefined;
    if (persona) {
      const maps = db
        .prepare(
          `SELECT subject_type, subject_id, subject_name FROM persona_mappings
           WHERE persona_id = ? AND status != 'Rejected' AND (run_id IS NULL OR run_id = ?)`,
        )
        .all(persona.id, this.runId) as Array<{ subject_type: string; subject_id: string | null; subject_name: string | null }>;
      let matched = 0;
      for (const m of maps) {
        const name = m.subject_name ?? '';
        if (m.subject_type === 'user') {
          const users = this.findUsers(m.subject_id || name);
          users.forEach((u) => acc.addUser(u));
          if (users.length) matched++;
        } else if (m.subject_type === 'profile') {
          if (acc.addProfileByName(name)) {
            matched++;
            const users = db.prepare(`SELECT id FROM sf_users WHERE run_id = ? AND lower(profile_name) = lower(?)`).all(this.runId, name) as Array<{ id: string }>;
            users.forEach((u) => acc.userIds.add(u.id));
          }
        } else if (acc.addPermissionSetOrGroup(name)) {
          matched++;
        }
      }
      if (matched) {
        out.note = `Persona "${persona.name}" resolved from Persona Management (${matched} of ${maps.length} mapping(s) found in this run).`;
        if (matched < maps.length) acc.review.add(`${maps.length - matched} persona mapping(s) were not found in this run.`);
        return true;
      }
    }
    const byTitle = db
      .prepare('SELECT id, username, name, profile_id, profile_name, title FROM sf_users WHERE run_id = ? AND (lower(trim(title)) = lower(?) OR lower(trim(title)) = lower(?))')
      .all(this.runId, input, bare) as UserRow[];
    if (!byTitle.length) return false;
    byTitle.forEach((u) => acc.addUser(u));
    out.note = `Persona resolved to ${byTitle.length} user(s) in this run whose job title is "${byTitle[0].title}". Their access is combined.`;
    return true;
  }
}

class Accumulator {
  psIds = new Set<string>();
  userIds = new Set<string>();
  review = new Set<string>();
  unlinkedProfiles = new Set<string>();
  private holderKeys = new Set<string>();
  holders: Holder[] = [];

  constructor(private runId: string) {}

  private holder(kind: Holder['kind'], name: string | null) {
    if (!name) return;
    const k = `${kind}:${lower(name)}`;
    if (this.holderKeys.has(k)) return;
    this.holderKeys.add(k);
    this.holders.push({ kind, name });
  }

  addProfileByName(name: string) {
    const p = getDb()
      .prepare('SELECT id, name, permission_set_id FROM sf_profiles WHERE run_id = ? AND lower(name) = lower(?)')
      .get(this.runId, name.trim()) as { id: string; name: string; permission_set_id: string | null } | undefined;
    if (!p) return false;
    this.addProfile(p);
    return true;
  }

  private addProfile(p: { name: string; permission_set_id: string | null }) {
    this.holder('Profile', p.name);
    if (p.permission_set_id) this.psIds.add(p.permission_set_id);
    else this.unlinkedProfiles.add(p.name);
  }

  addPermissionSetOrGroup(name: string) {
    const db = getDb();
    const params = { run: this.runId, name: name.trim() };
    const ps = db
      .prepare(
        `SELECT id, api_name FROM sf_permission_sets WHERE run_id = @run AND (lower(api_name) = lower(@name) OR lower(label) = lower(@name))
         ORDER BY is_owned_by_profile LIMIT 1`,
      )
      .get(params) as { id: string; api_name: string } | undefined;
    if (ps) {
      this.psIds.add(ps.id);
      this.holder('PermissionSet', ps.api_name);
      return true;
    }
    const psg = db
      .prepare('SELECT id, developer_name FROM sf_psg WHERE run_id = @run AND (lower(developer_name) = lower(@name) OR lower(master_label) = lower(@name)) LIMIT 1')
      .get(params) as { id: string; developer_name: string } | undefined;
    if (!psg) return false;
    this.addGroup(psg.id);
    return true;
  }

  private addGroup(psgId: string) {
    const comps = getDb()
      .prepare('SELECT permission_set_id, permission_set_name, is_muting FROM sf_psg_components WHERE run_id = ? AND permission_set_group_id = ?')
      .all(this.runId, psgId) as Array<{ permission_set_id: string | null; permission_set_name: string | null; is_muting: number | null }>;
    for (const c of comps) {
      if (c.is_muting) {
        this.review.add(`Permission set group includes muting permission set ${c.permission_set_name ?? c.permission_set_id}; muted permissions are not subtracted.`);
        continue;
      }
      if (c.permission_set_id) this.psIds.add(c.permission_set_id);
      this.holder('PermissionSet', c.permission_set_name);
    }
  }

  addUser(u: UserRow) {
    const db = getDb();
    this.userIds.add(u.id);
    if (u.profile_id) {
      const p = db.prepare('SELECT name, permission_set_id FROM sf_profiles WHERE run_id = ? AND id = ?').get(this.runId, u.profile_id) as
        | { name: string; permission_set_id: string | null }
        | undefined;
      if (p) this.addProfile(p);
      else if (u.profile_name) this.addProfileByName(u.profile_name);
    }
    const assigned = db
      .prepare('SELECT permission_set_id, permission_set_name, permission_set_group_id, is_profile FROM sf_ps_assignments WHERE run_id = ? AND assignee_id = ?')
      .all(this.runId, u.id) as Array<{ permission_set_id: string | null; permission_set_name: string | null; permission_set_group_id: string | null; is_profile: number | null }>;
    for (const a of assigned) {
      if (a.permission_set_group_id) this.addGroup(a.permission_set_group_id);
      if (a.permission_set_id) this.psIds.add(a.permission_set_id);
      if (!a.is_profile) this.holder('PermissionSet', a.permission_set_name);
    }
  }
}
