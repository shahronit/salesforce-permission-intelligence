import { getDb, nowIso, newId } from '../db/client.js';
import { getRunScope } from '../jobs/scope.js';

export type CompareOptions = { leftLabel?: string; rightLabel?: string; name?: string; batchId?: string };

type RunMeta = { id: string; name: string | null; org_id: string | null; org_name: string | null; environment_label: string | null; alias: string | null };

type Row = Record<string, unknown> & { k: string };

type Section = {
  category: string;
  label: string;
  /** Coverage category that must have been retrieved in both runs for the comparison to be meaningful. */
  coverage: string;
  sql: string;
  value: (r: Row) => string;
  /** Explains a row present on only one side. */
  missingNote?: string;
};

export const COMPARISON_CATEGORY_LABELS: Record<string, string> = {
  scope: 'Scope and organizations',
  permission_sets: 'Permission sets',
  profiles: 'Profiles',
  permission_set_groups: 'Permission set groups',
  psg_components: 'Permission set group components',
  object_permissions: 'Object permissions',
  field_level_security: 'Field-level security',
  system_permissions: 'System permissions',
  record_types: 'Record type visibility',
  setup_entity_access: 'Apex, Visualforce, custom permission, and app access',
  tab_settings: 'Tab settings',
  public_groups: 'Public groups',
  roles: 'Roles',
  sharing_owd: 'Organization-wide defaults',
};

/**
 * Who holds a permission, by a name that is stable across orgs: the profile name for profile-owned permission
 * sets, else the permission set API name. Profile-owned sets whose profile could not be resolved are excluded,
 * because their names embed org-specific profile IDs.
 */
function holder(alias: string, idCol: string, nameCol: string) {
  return {
    join: `LEFT JOIN sf_profiles pr ON pr.run_id = ${alias}.run_id AND pr.permission_set_id = ${alias}.${idCol}`,
    expr: `COALESCE('Profile: ' || pr.name, 'Permission set: ' || ${alias}.${nameCol})`,
    stable: `(pr.name IS NOT NULL OR ${alias}.${nameCol} NOT LIKE 'X00e%')`,
  };
}

const OBJECT_FLAGS: Array<[string, string]> = [
  ['permissions_read', 'Read'],
  ['permissions_create', 'Create'],
  ['permissions_edit', 'Edit'],
  ['permissions_delete', 'Delete'],
  ['permissions_view_all', 'View All'],
  ['permissions_modify_all', 'Modify All'],
];
const FIELD_FLAGS: Array<[string, string]> = [
  ['permissions_read', 'Read'],
  ['permissions_edit', 'Edit'],
];

/** "Read, Edit" from TRUE flags; non-boolean statuses such as INACCESSIBLE are shown rather than read as FALSE. */
function access(flags: Array<[string, string]>) {
  return (r: Row) => {
    const granted: string[] = [];
    const other: string[] = [];
    for (const [col, label] of flags) {
      const v = String(r[col] ?? '');
      if (v === 'TRUE') granted.push(label);
      else if (v !== 'FALSE' && v !== '') other.push(`${label}: ${v}`);
    }
    return [granted.join(', ') || 'No access', ...other].join('; ');
  };
}

function sections(): Section[] {
  const o = holder('o', 'permission_set_id', 'permission_set_name');
  const f = holder('f', 'permission_set_id', 'permission_set_name');
  const s = holder('s', 'permission_set_id', 'permission_set_name');
  const e = holder('e', 'parent_id', 'parent_name');
  const t = holder('t', 'parent_id', 'parent_name');
  return [
    {
      category: 'permission_sets',
      label: 'Permission sets',
      coverage: 'permission_sets',
      sql: `SELECT api_name AS k, label, license FROM sf_permission_sets WHERE run_id = ? AND is_owned_by_profile = 0`,
      value: (r) => [r.label, r.license ? `license ${r.license}` : null].filter(Boolean).join(', ') || 'Present',
    },
    {
      category: 'profiles',
      label: 'Profiles',
      coverage: 'profiles',
      sql: `SELECT name AS k, user_license FROM sf_profiles WHERE run_id = ?`,
      value: (r) => (r.user_license ? `License ${r.user_license}` : 'Present'),
    },
    {
      category: 'permission_set_groups',
      label: 'Permission set groups',
      coverage: 'permission_set_groups',
      sql: `SELECT developer_name AS k, master_label FROM sf_psg WHERE run_id = ?`,
      value: (r) => String(r.master_label ?? 'Present'),
    },
    {
      category: 'psg_components',
      label: 'Permission set group components',
      coverage: 'permission_set_groups',
      sql: `SELECT g.developer_name || ' > ' || c.permission_set_name AS k, c.is_muting
            FROM sf_psg_components c JOIN sf_psg g ON g.run_id = c.run_id AND g.id = c.permission_set_group_id
            WHERE c.run_id = ?`,
      value: (r) => (r.is_muting ? 'Muting permission set' : 'Included'),
    },
    {
      category: 'object_permissions',
      label: 'Object permissions',
      coverage: 'object_permissions',
      sql: `SELECT ${o.expr} || ' | ' || o.sobject_type AS k, o.*
            FROM perm_object o ${o.join} WHERE o.run_id = ? AND ${o.stable}`,
      value: access(OBJECT_FLAGS),
      missingNote: 'No object permission row for this holder and object.',
    },
    {
      category: 'field_level_security',
      label: 'Field-level security',
      coverage: 'field_level_security',
      sql: `SELECT ${f.expr} || ' | ' || f.field AS k, f.*
            FROM perm_field f ${f.join} WHERE f.run_id = ? AND ${f.stable}`,
      value: access(FIELD_FLAGS),
      missingNote: 'No field permission row for this holder and field.',
    },
    {
      category: 'system_permissions',
      label: 'System permissions',
      coverage: 'system_permissions',
      sql: `SELECT ${s.expr} || ' | ' || s.permission_name AS k
            FROM perm_system s ${s.join} WHERE s.run_id = ? AND s.granted = 'TRUE' AND ${s.stable}`,
      value: () => 'Granted',
      missingNote: 'Not granted, or the profile or permission set does not exist.',
    },
    {
      category: 'record_types',
      label: 'Record type visibility',
      coverage: 'record_type_permissions',
      sql: `SELECT source_kind || ': ' || parent_name || ' | ' || sobject_type || '.' || developer_name AS k, visible, is_default
            FROM perm_record_type WHERE run_id = ?`,
      value: (r) => [r.visible === 'TRUE' ? 'Visible' : 'Not visible', r.is_default === 'TRUE' ? 'Default' : null].filter(Boolean).join(', '),
    },
    {
      category: 'setup_entity_access',
      label: 'Apex, Visualforce, custom permission, and app access',
      coverage: 'apex_class_access',
      sql: `SELECT ${e.expr} || ' | ' || e.setup_entity_type || ': ' || e.setup_entity_name AS k
            FROM perm_setup_entity e ${e.join}
            WHERE e.run_id = ? AND e.setup_entity_name IS NOT NULL AND ${e.stable}`,
      value: () => 'Enabled',
      missingNote: 'Not enabled, or the profile or permission set does not exist.',
    },
    {
      category: 'tab_settings',
      label: 'Tab settings',
      coverage: 'application_tab_access',
      sql: `SELECT ${t.expr} || ' | ' || t.tab_name AS k, t.visibility
            FROM perm_tab t ${t.join} WHERE t.run_id = ? AND ${t.stable}`,
      value: (r) => String(r.visibility ?? ''),
    },
    {
      category: 'public_groups',
      label: 'Public groups',
      coverage: 'roles_public_groups',
      sql: `SELECT developer_name AS k, name FROM sf_groups WHERE run_id = ? AND type = 'Regular' AND developer_name IS NOT NULL`,
      value: (r) => String(r.name ?? 'Present'),
    },
    {
      category: 'roles',
      label: 'Roles',
      coverage: 'roles_public_groups',
      sql: `SELECT r.developer_name AS k, p.developer_name AS parent
            FROM sf_roles r LEFT JOIN sf_roles p ON p.run_id = r.run_id AND p.id = r.parent_role_id
            WHERE r.run_id = ? AND r.developer_name IS NOT NULL`,
      value: (r) => (r.parent ? `Reports to ${r.parent}` : 'Top of hierarchy'),
    },
    {
      category: 'sharing_owd',
      label: 'Organization-wide defaults',
      coverage: 'sharing_owd_rules',
      sql: `SELECT qualified_api_name AS k, internal_sharing_model, external_sharing_model FROM sharing_owd WHERE run_id = ?`,
      value: (r) => `Internal ${r.internal_sharing_model ?? '?'}, external ${r.external_sharing_model ?? '?'}`,
    },
  ];
}

function runMeta(runId: string) {
  return getDb()
    .prepare(
      `SELECT r.id, r.name, r.org_id, r.org_name, r.environment_label, e.alias
       FROM runs r LEFT JOIN environments e ON e.id = r.environment_id WHERE r.id = ?`,
    )
    .get(runId) as RunMeta | undefined;
}

function cleanLabel(s: string | undefined) {
  return (s ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
}

/** Retrieval status of a category in a run, or null when it was retrieved and can be compared. */
function notRetrieved(runId: string, coverage: string): string | null {
  const row = getDb().prepare('SELECT status FROM category_coverage WHERE run_id = ? AND category = ?').get(runId, coverage) as
    | { status: string | null }
    | undefined;
  if (!row) return 'not extracted in this run';
  if (row.status === 'Failed') return 'retrieval failed';
  return null;
}

/**
 * Compares two runs by API name, never by record ID. Read-only: it only reads extracted rows and never
 * changes either org. `leftRunId` is the baseline (for example Production), `rightRunId` the org being checked.
 */
export function compareRuns(leftRunId: string, rightRunId: string, opts: CompareOptions = {}) {
  if (leftRunId === rightRunId) throw Object.assign(new Error('Choose two different runs to compare.'), { statusCode: 400 });
  const left = runMeta(leftRunId);
  const right = runMeta(rightRunId);
  if (!left || !right) throw Object.assign(new Error('Run not found'), { statusCode: 404 });

  let leftLabel = cleanLabel(opts.leftLabel) || left.alias || left.environment_label || 'Org A';
  let rightLabel = cleanLabel(opts.rightLabel) || right.alias || right.environment_label || 'Org B';
  if (leftLabel.toLowerCase() === rightLabel.toLowerCase()) {
    leftLabel = `${leftLabel} (A)`;
    rightLabel = `${rightLabel} (B)`;
  }
  const name = cleanLabel(opts.name) || `${leftLabel} vs ${rightLabel}`;

  const db = getDb();
  const id = newId('cmp_');
  db.prepare(
    `INSERT INTO comparisons(id, production_run_id, sandbox_run_id, created_at, status, name, left_label, right_label, batch_id)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  ).run(id, leftRunId, rightRunId, nowIso(), 'Completed', name, leftLabel, rightLabel, opts.batchId ?? null);
  const ins = db.prepare(
    `INSERT INTO comparison_rows(comparison_id,category,resource_key,resource_api_name,production_value,sandbox_value,difference_status,source_metadata,explanation,review_status)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
  );

  db.transaction(() => {
    const orgNote = (side: string, m: RunMeta) => `${side}: ${m.org_name ?? 'unknown org'} (${m.org_id ?? 'not verified'}, ${m.environment_label ?? 'Unknown'})`;
    if (left.org_id && left.org_id === right.org_id) {
      ins.run(
        id, 'scope', 'same_org', 'Organizations', orgNote(leftLabel, left), orgNote(rightLabel, right), 'Same organization', 'runs',
        'Both runs come from the same Salesforce org (same verified Organization ID). Differences reflect changes between the two extraction times, not between two environments.',
        'Unreviewed',
      );
    }
    const mismatch = scopeMismatch(leftRunId, rightRunId);
    if (mismatch) {
      ins.run(
        id, 'scope', 'run_scope', 'Extraction scope', mismatch.production, mismatch.sandbox, 'Scope mismatch', 'run_scope',
        'The two runs were extracted with different scopes. Items outside the narrower scope appear as missing on one side.',
        'Unreviewed',
      );
    }

    for (const sec of sections()) {
      const gapL = notRetrieved(leftRunId, sec.coverage);
      const gapR = notRetrieved(rightRunId, sec.coverage);
      if (gapL || gapR) {
        ins.run(
          id, sec.category, 'not_compared', sec.label, gapL ? `Not compared: ${gapL}` : 'Retrieved', gapR ? `Not compared: ${gapR}` : 'Retrieved',
          'Not compared', sec.coverage,
          `${sec.label} were not compared because they were not retrieved in ${[gapL ? leftLabel : null, gapR ? rightLabel : null].filter(Boolean).join(' and ')}. Missing data is not treated as missing access.`,
          'Unreviewed',
        );
        continue;
      }
      const l = valueMap(leftRunId, sec);
      const r = valueMap(rightRunId, sec);
      for (const key of new Set([...l.keys(), ...r.keys()])) {
        const a = l.get(key);
        const b = r.get(key);
        let status: string;
        let explanation: string;
        if (a == null && b != null) {
          status = `Missing in ${leftLabel}`;
          explanation = `Present in ${rightLabel}, missing in ${leftLabel}.${sec.missingNote ? ` ${sec.missingNote}` : ''}`;
        } else if (b == null && a != null) {
          status = `Missing in ${rightLabel}`;
          explanation = `Present in ${leftLabel}, missing in ${rightLabel}.${sec.missingNote ? ` ${sec.missingNote}` : ''}`;
        } else if (a !== b) {
          status = 'Different';
          explanation = 'Same API name in both orgs, different configured value.';
        } else {
          continue;
        }
        ins.run(id, sec.category, key, key, a ?? null, b ?? null, status, sec.coverage, explanation, 'Unreviewed');
      }
    }
  })();
  return id;
}

function valueMap(runId: string, sec: Section) {
  const rows = getDb().prepare(sec.sql).all(runId) as Row[];
  return new Map(rows.filter((r) => r.k != null).map((r) => [String(r.k), sec.value(r)]));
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

/** Per category, how many items are missing on each side, different, or not compared. */
export function comparisonSummary(comparisonId: string) {
  const rows = getDb()
    .prepare('SELECT category, difference_status AS status, COUNT(*) AS n FROM comparison_rows WHERE comparison_id = ? GROUP BY category, difference_status')
    .all(comparisonId) as Array<{ category: string; status: string; n: number }>;
  return rows.map((r) => ({ ...r, label: COMPARISON_CATEGORY_LABELS[r.category] ?? r.category }));
}
