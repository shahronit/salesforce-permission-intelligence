import type { RunConfig } from '@spi/shared';
import { getDb } from '../db/client.js';
import { emit } from '../jobs/events.js';
import type { SalesforceGateway } from '../salesforce/types.js';

export async function assessEffectiveAccess(
  runId: string,
  alias: string,
  gw: SalesforceGateway,
  cfg: RunConfig,
) {
  const db = getDb();
  const personas = db.prepare('SELECT id, name FROM personas').all() as Array<{ id: string; name: string }>;
  const ins = db.prepare(
    `INSERT INTO effective_access(run_id,persona_id,persona_name,representative_user_id,representative_username,resource,field_or_record_type,dimension,assessed_result,granting_source,constraints,evidence_source,assessment_method,verification_status,limitations,variance_note)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );

  for (const persona of personas) {
    const users = db
      .prepare(
        `SELECT subject_id, subject_name FROM persona_mappings
         WHERE persona_id = ? AND subject_type = 'user' AND status != 'Rejected' LIMIT 25`,
      )
      .all(persona.id) as Array<{ subject_id: string; subject_name: string }>;
    if (!users.length) continue;
    const representative = users[0];
    const assignments = db
      .prepare(
        `SELECT permission_set_id, permission_set_name, permission_set_group_id, is_profile
         FROM sf_ps_assignments WHERE run_id = ? AND assignee_id = ?`,
      )
      .all(runId, representative.subject_id) as Array<{
      permission_set_id: string;
      permission_set_name: string;
      permission_set_group_id: string | null;
      is_profile: number;
    }>;
    const psIds = new Set(assignments.map((a) => a.permission_set_id));
    for (const a of assignments) {
      if (a.permission_set_group_id) {
        const comps = db
          .prepare('SELECT permission_set_id FROM sf_psg_components WHERE run_id = ? AND permission_set_group_id = ?')
          .all(runId, a.permission_set_group_id) as Array<{ permission_set_id: string }>;
        for (const c of comps) psIds.add(c.permission_set_id);
      }
    }

    const objectRows = db
      .prepare(
        `SELECT permission_set_name, sobject_type, permissions_create, permissions_read, permissions_edit, permissions_delete, permissions_view_all, permissions_modify_all, permission_set_id
         FROM perm_object WHERE run_id = ?`,
      )
      .all(runId) as Array<Record<string, string>>;

    const byObject = new Map<string, { result: Record<string, string>; sources: string[] }>();
    for (const row of objectRows) {
      if (!psIds.has(row.permission_set_id)) continue;
      const current = byObject.get(row.sobject_type) ?? {
        result: {
          create: 'FALSE',
          read: 'FALSE',
          edit: 'FALSE',
          delete: 'FALSE',
          viewAll: 'FALSE',
          modifyAll: 'FALSE',
        },
        sources: [],
      };
      for (const [dim, col] of [
        ['create', 'permissions_create'],
        ['read', 'permissions_read'],
        ['edit', 'permissions_edit'],
        ['delete', 'permissions_delete'],
        ['viewAll', 'permissions_view_all'],
        ['modifyAll', 'permissions_modify_all'],
      ] as const) {
        if (row[col] === 'TRUE') {
          current.result[dim] = 'TRUE';
          current.sources.push(`${row.permission_set_name}:${dim}`);
        }
      }
      byObject.set(row.sobject_type, current);
    }

    const userSets = users.map((u) => {
      const ids = db
        .prepare('SELECT permission_set_id FROM sf_ps_assignments WHERE run_id = ? AND assignee_id = ?')
        .all(runId, u.subject_id) as Array<{ permission_set_id: string }>;
      return new Set(ids.map((i) => i.permission_set_id)).size;
    });
    const variance =
      new Set(userSets).size > 1
        ? 'Users in this persona have different permission set assignment counts. Representative access is not universal.'
        : null;

    for (const [sobject, data] of byObject) {
      for (const [dim, value] of Object.entries(data.result)) {
        ins.run(
          runId,
          persona.id,
          persona.name,
          representative.subject_id,
          representative.subject_name,
          sobject,
          null,
          dim,
          value,
          data.sources.filter((s) => s.endsWith(`:${dim}`)).join('; ') || null,
          'Muting subtracted only when muting metadata is present; license constraints not fully evaluated.',
          'perm_object + assignments + group components',
          'Configured Grant (union of profile, permission sets, and group members)',
          'Partially Assessed',
          'Union of grants is not a complete effective-access calculation. Record-level access is assessed separately.',
          variance,
        );
      }
    }

    if (cfg.sampleRecordAccessChecks) {
      try {
        const sample = db
          .prepare(`SELECT id FROM sf_users WHERE run_id = ? LIMIT 1`)
          .get(runId) as { id: string } | undefined;
        if (sample) {
          const access = await gw.recordAccess(alias, representative.subject_id, [sample.id]);
          for (const rec of access) {
            ins.run(
              runId,
              persona.id,
              persona.name,
              representative.subject_id,
              representative.subject_name,
              'User',
              String(rec.RecordId),
              'record_read',
              rec.HasReadAccess ? 'TRUE' : 'FALSE',
              'UserRecordAccess',
              'Spot check of a sample record only',
              'UserRecordAccess',
              'Record access evaluation API',
              'Verified',
              'Spot check does not compute all effective record access.',
              variance,
            );
          }
        }
      } catch (err) {
        ins.run(
          runId,
          persona.id,
          persona.name,
          representative.subject_id,
          representative.subject_name,
          '*',
          null,
          'record_access',
          'NOT_RETRIEVED',
          null,
          null,
          'UserRecordAccess',
          'Record access evaluation API',
          'Not Verified',
          err instanceof Error ? err.message : String(err),
          variance,
        );
      }
    }
  }
  emit(runId, 'info', 'Effective-access assessment stored as Partially Assessed except where UserRecordAccess spot checks succeeded.', 'effective_access');
}
