import { getDb, nowIso, newId } from '../db/client.js';
import { emit } from '../jobs/events.js';

export async function inferPersonas(runId: string, environmentId: string) {
  const db = getDb();
  const users = db
    .prepare(
      `SELECT u.id, u.username, u.name, u.profile_id, u.profile_name, u.role_name, u.department, u.title,
              GROUP_CONCAT(DISTINCT a.permission_set_group_id) AS psg
       FROM sf_users u
       LEFT JOIN sf_ps_assignments a ON a.run_id = u.run_id AND a.assignee_id = u.id AND a.permission_set_group_id IS NOT NULL
       WHERE u.run_id = ?
       GROUP BY u.id`,
    )
    .all(runId) as Array<{
    id: string;
    username: string;
    name: string;
    profile_id: string;
    profile_name: string;
    role_name: string | null;
    department: string | null;
    title: string | null;
    psg: string | null;
  }>;

  const clusters = new Map<string, typeof users>();
  for (const u of users) {
    const key = [
      u.profile_name ?? 'noprofile',
      (u.psg ?? '').split(',').filter(Boolean).sort().join('+') || 'nopsg',
      normalize(u.department),
      normalize(u.title) || normalize(u.role_name),
    ].join('|');
    const list = clusters.get(key) ?? [];
    list.push(u);
    clusters.set(key, list);
  }

  const existing = db.prepare('SELECT id, name FROM personas').all() as Array<{ id: string; name: string }>;
  const byName = new Map(existing.map((p) => [p.name, p.id]));

  for (const [, members] of clusters) {
    const sample = members[0];
    const name = proposeName(sample);
    let personaId = byName.get(name);
    if (!personaId) {
      personaId = newId('per_');
      db.prepare(
        `INSERT INTO personas(id,name,description,business_role,mapping_criteria,mapping_status,mapping_source,last_validated_at,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        personaId,
        name,
        `Proposed from profile ${sample.profile_name}, role ${sample.role_name ?? 'none'}, title ${sample.title ?? 'none'}.`,
        sample.title ?? sample.role_name ?? sample.profile_name,
        `profile=${sample.profile_name}; department=${sample.department ?? ''}; title=${sample.title ?? ''}`,
        'Proposed',
        'Inferred from extraction metadata',
        null,
        nowIso(),
        nowIso(),
      );
      byName.set(name, personaId);
      db.prepare('INSERT INTO persona_history(persona_id, action, actor, detail, ts) VALUES(?,?,?,?,?)').run(
        personaId,
        'inferred',
        'system',
        `Created from run ${runId} with ${members.length} users`,
        nowIso(),
      );
    }
    const mapIns = db.prepare(
      `INSERT INTO persona_mappings(id,persona_id,subject_type,subject_id,subject_name,criteria,status,evidence_json,source,environment_id,run_id,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    mapIns.run(
      newId('map_'),
      personaId,
      'profile',
      sample.profile_id,
      sample.profile_name,
      'profile match',
      'Proposed',
      JSON.stringify({ profile: sample.profile_name, users: members.length }),
      'inferred',
      environmentId,
      runId,
      nowIso(),
    );
    for (const u of members) {
      mapIns.run(
        newId('map_'),
        personaId,
        'user',
        u.id,
        u.username,
        'cluster member',
        'Proposed',
        JSON.stringify({ profile: u.profile_name, role: u.role_name, title: u.title }),
        'inferred',
        environmentId,
        runId,
        nowIso(),
      );
    }
  }
  emit(runId, 'info', `Proposed ${clusters.size} persona clusters from ${users.length} users. Status remains Proposed until approved.`, 'persona_mapping');
}

function normalize(v: string | null) {
  return (v ?? '').trim().toLowerCase() || '';
}

function proposeName(u: { title: string | null; role_name: string | null; profile_name: string; department: string | null }) {
  if (u.title && u.title.length > 2) return u.title.trim();
  if (u.role_name) return u.role_name.trim();
  if (u.department && u.profile_name) return `${u.department} — ${u.profile_name}`;
  return u.profile_name || 'Unnamed persona';
}
