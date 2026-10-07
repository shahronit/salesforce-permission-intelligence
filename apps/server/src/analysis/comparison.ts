import { getDb, nowIso, newId } from '../db/client.js';
import { getRunScope } from '../jobs/scope.js';

export function compareRuns(productionRunId: string, sandboxRunId: string) {
  const db = getDb();
  const id = newId('cmp_');
  db.prepare('INSERT INTO comparisons(id, production_run_id, sandbox_run_id, created_at, status) VALUES(?,?,?,?,?)').run(
    id,
    productionRunId,
    sandboxRunId,
    nowIso(),
    'Completed',
  );
  const ins = db.prepare(
    `INSERT INTO comparison_rows(comparison_id,category,resource_key,resource_api_name,production_value,sandbox_value,difference_status,source_metadata,explanation,review_status)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
  );

  const mismatch = scopeMismatch(productionRunId, sandboxRunId);
  if (mismatch) {
    ins.run(
      id,
      'scope',
      'run_scope',
      'run_scope',
      mismatch.production,
      mismatch.sandbox,
      'Scope mismatch',
      'run_scope',
      'The two runs were extracted with different scopes. Rows outside the narrower scope will appear as one-sided differences.',
      'Unreviewed',
    );
  }

  diff(
    ins,
    id,
    'permission_sets',
    keys(productionRunId, 'SELECT api_name AS k, label AS v FROM sf_permission_sets WHERE run_id=? AND is_owned_by_profile=0'),
    keys(sandboxRunId, 'SELECT api_name AS k, label AS v FROM sf_permission_sets WHERE run_id=? AND is_owned_by_profile=0'),
  );
  diff(
    ins,
    id,
    'object_permissions',
    keys(
      productionRunId,
      `SELECT (permission_set_name || '|' || sobject_type) AS k,
              (permissions_create||','||permissions_read||','||permissions_edit||','||permissions_delete||','||permissions_view_all||','||permissions_modify_all) AS v
       FROM perm_object WHERE run_id=?`,
    ),
    keys(
      sandboxRunId,
      `SELECT (permission_set_name || '|' || sobject_type) AS k,
              (permissions_create||','||permissions_read||','||permissions_edit||','||permissions_delete||','||permissions_view_all||','||permissions_modify_all) AS v
       FROM perm_object WHERE run_id=?`,
    ),
  );
  diff(
    ins,
    id,
    'system_permissions',
    keys(
      productionRunId,
      `SELECT (permission_set_name || '|' || permission_name) AS k, granted AS v FROM perm_system WHERE run_id=?`,
    ),
    keys(
      sandboxRunId,
      `SELECT (permission_set_name || '|' || permission_name) AS k, granted AS v FROM perm_system WHERE run_id=?`,
    ),
  );
  diff(
    ins,
    id,
    'record_types',
    keys(
      productionRunId,
      `SELECT (source_kind||'|'||parent_name||'|'||sobject_type||'|'||developer_name) AS k, (visible||':'||is_default) AS v FROM perm_record_type WHERE run_id=?`,
    ),
    keys(
      sandboxRunId,
      `SELECT (source_kind||'|'||parent_name||'|'||sobject_type||'|'||developer_name) AS k, (visible||':'||is_default) AS v FROM perm_record_type WHERE run_id=?`,
    ),
  );
  return id;
}

function scopeSignature(runId: string) {
  const s = getRunScope(runId);
  if (!s) return { label: 'Full org inventory', key: 'full' };
  const key = JSON.stringify({
    // Profile-owned permission set names embed org-specific profile IDs, so they are not comparable.
    ps: s.psIds ? s.permissionSets.map((p) => p.name).filter((n) => !/^X00e/i.test(n)).sort() : null,
    app: s.app?.developerName ?? null,
    objects: s.objects ? [...s.objects].sort() : null,
  });
  return { label: s.label, key };
}

export function scopeMismatch(productionRunId: string, sandboxRunId: string) {
  const p = scopeSignature(productionRunId);
  const s = scopeSignature(sandboxRunId);
  return p.key === s.key ? null : { production: p.label, sandbox: s.label };
}

function keys(runId: string, sql: string) {
  const rows = getDb().prepare(sql).all(runId) as Array<{ k: string; v: string }>;
  return new Map(rows.map((r) => [r.k, r.v]));
}

function diff(
  ins: { run: (...args: unknown[]) => unknown },
  comparisonId: string,
  category: string,
  prod: Map<string, string>,
  sand: Map<string, string>,
) {
  const all = new Set([...prod.keys(), ...sand.keys()]);
  for (const key of all) {
    const p = prod.get(key);
    const s = sand.get(key);
    let status = 'Same';
    let explanation = 'Values match on API-name key.';
    if (p == null && s != null) {
      status = 'Sandbox only';
      explanation = 'Present in Sandbox and missing in Production. Confirm the metadata is not environment-specific.';
    } else if (s == null && p != null) {
      status = 'Production only';
      explanation = 'Present in Production and missing in Sandbox.';
    } else if (p !== s) {
      status = 'Different';
      explanation = 'Same API-name key, different configured value.';
    } else {
      continue;
    }
    ins.run(comparisonId, category, key, key, p ?? null, s ?? null, status, category, explanation, 'Unreviewed');
  }
}
