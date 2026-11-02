import { describeScope, isScoped, personaNameFromRun, suggestRunName, type RunConfig, type RunScope } from '@spi/shared';
import { getDb } from '../db/client.js';
import { chunk } from '../salesforce/soqlGuard.js';
import { getAppScope, listApps, queryIn, soqlInList } from '../salesforce/scopeLookups.js';
import type { SalesforceGateway } from '../salesforce/types.js';
import { addException, emit } from './events.js';

export type ResolvedScope = {
  label: string;
  sameOrg: boolean;
  /** null means "no filter on this dimension"; [] means "filter that matches nothing". */
  psIds: string[] | null;
  permissionSets: Array<{ id: string; name: string; type: string | null }>;
  profileIds: string[] | null;
  psgIds: string[] | null;
  userIds: string[] | null;
  users: Array<{ id: string; name: string; username: string }>;
  objects: string[] | null;
  tabNames: string[] | null;
  app: { definitionId: string; applicationId: string | null; developerName: string; label: string } | null;
  unmappedTabs: string[];
  notes: string[];
};

type Cond = [field: string, values: string[] | null];

/**
 * Builds one or more read-only SOQL statements for `base` (which must not contain WHERE),
 * AND-ing each non-null IN filter. The longest list is chunked; an empty list yields no queries.
 */
export function buildScopedSoql(base: string, conds: Cond[], extraWhere?: string, size = 200): string[] {
  const active = conds.filter((c): c is [string, string[]] => c[1] !== null);
  if (active.some(([, v]) => v.length === 0)) return [];
  if (!active.length) return [extraWhere ? `${base} WHERE ${extraWhere}` : base];
  const longest = active.reduce((a, b) => (b[1].length > a[1].length ? b : a));
  const fixed = active.filter((c) => c !== longest).map(([f, v]) => `${f} IN (${soqlInList(v)})`);
  return chunk([...new Set(longest[1])], size).map((part) => {
    const clauses = [`${longest[0]} IN (${soqlInList(part)})`, ...fixed];
    if (extraWhere) clauses.push(extraWhere);
    return `${base} WHERE ${clauses.join(' AND ')}`;
  });
}

export async function resolveScope(
  runId: string,
  alias: string,
  orgId: string,
  scope: RunScope | null | undefined,
  gw: SalesforceGateway,
): Promise<ResolvedScope | null> {
  if (!isScoped(scope)) return null;
  const sameOrg = !scope.orgId || scope.orgId === orgId;
  const notes: string[] = [];
  const resolved: ResolvedScope = {
    label: describeScope(scope),
    sameOrg,
    psIds: null,
    permissionSets: [],
    profileIds: null,
    psgIds: null,
    userIds: null,
    users: [],
    objects: null,
    tabNames: null,
    app: null,
    unmappedTabs: [],
    notes,
  };

  if (scope.permissionSetIds.length) {
    let ids = scope.permissionSetIds;
    if (!sameOrg) {
      notes.push('Permission sets were matched by API name and profile name because this org differs from the lookup org.');
      const regularNames = scope.permissionSetNames.filter((n) => !/^X00e/i.test(n));
      const byName = await queryIn(gw, alias, regularNames, (l) => `SELECT Id, Name FROM PermissionSet WHERE Name IN (${l})`);
      const byProfile = await queryIn(
        gw,
        alias,
        scope.profileNames,
        (l) => `SELECT Id, Name FROM PermissionSet WHERE IsOwnedByProfile = true AND Profile.Name IN (${l})`,
      );
      ids = [...byName, ...byProfile].map((r) => String(r.Id));
      const found = new Set(byName.map((r) => String(r.Name)));
      const missing = regularNames.filter((n) => !found.has(n));
      if (missing.length) {
        addException(runId, 'permission_sets', 'warning', 'SCOPE_PS_NOT_FOUND', `Permission sets not found in this org: ${missing.join(', ')}`);
      }
    }
    const rows = await queryIn(
      gw,
      alias,
      ids,
      (l) => `SELECT Id, Name, Type, ProfileId, PermissionSetGroupId FROM PermissionSet WHERE Id IN (${l})`,
    );
    resolved.psIds = rows.map((r) => String(r.Id));
    resolved.permissionSets = rows.map((r) => ({ id: String(r.Id), name: String(r.Name), type: r.Type == null ? null : String(r.Type) }));
    resolved.profileIds = [...new Set(rows.map((r) => r.ProfileId).filter(Boolean).map(String))];
    resolved.psgIds = [...new Set(rows.map((r) => r.PermissionSetGroupId).filter(Boolean).map(String))];
    const missingIds = ids.filter((id) => !resolved.psIds!.includes(id));
    if (missingIds.length) {
      addException(runId, 'permission_sets', 'warning', 'SCOPE_PS_MISSING', `${missingIds.length} selected permission set(s) were not returned by the org`, missingIds.join(','));
    }
  }

  if (scope.userIds.length) {
    if (sameOrg) {
      resolved.userIds = scope.userIds;
      resolved.users = scope.users;
    } else {
      notes.push('User filter not applied: user IDs are org-specific. Assignments are limited by permission set only.');
      addException(runId, 'user_assignments', 'warning', 'SCOPE_USERS_SKIPPED', 'Selected users come from a different org; the user filter was not applied.');
    }
  }

  if (scope.app) {
    try {
      let definitionId = scope.app.definitionId;
      if (!sameOrg) {
        const match = (await listApps(gw, alias)).find((a) => a.developerName === scope.app!.developerName);
        if (!match) throw new Error(`App ${scope.app.developerName} not found in this org`);
        definitionId = match.definitionId;
      }
      const preview = await getAppScope(gw, alias, definitionId);
      resolved.app = {
        definitionId: preview.app.definitionId,
        applicationId: preview.app.applicationId,
        developerName: preview.app.developerName,
        label: preview.app.label,
      };
      resolved.objects = preview.objectApiNames;
      resolved.tabNames = preview.tabNames;
      resolved.unmappedTabs = preview.unmappedTabs;
      if (preview.visibilityError) {
        addException(runId, 'application_tab_access', 'warning', 'APP_VISIBILITY', preview.visibilityError);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!sameOrg) throw new Error(`App scope could not be resolved: ${message}`);
      addException(runId, 'application_tab_access', 'warning', 'APP_SCOPE_STALE', `Using app scope captured in the wizard: ${message}`);
      resolved.app = {
        definitionId: scope.app.definitionId,
        applicationId: scope.app.applicationId,
        developerName: scope.app.developerName,
        label: scope.app.label,
      };
      resolved.objects = scope.app.objectApiNames;
      resolved.tabNames = scope.app.tabNames;
    }
    for (const tab of resolved.unmappedTabs) {
      addException(runId, 'application_tab_access', 'warning', 'APP_TAB_NOT_APPLICABLE', `Tab "${tab}" is not tied to an object; object and field permissions are Not Applicable for it.`);
    }
  }

  getDb()
    .prepare('INSERT OR REPLACE INTO run_scope(run_id, label, resolved_json) VALUES(?,?,?)')
    .run(runId, resolved.label, JSON.stringify(resolved));
  emit(runId, 'info', resolved.label, 'connection_validation');
  for (const n of notes) emit(runId, 'warn', n, 'connection_validation');
  return resolved;
}

export function getRunScope(runId: string): ResolvedScope | null {
  const row = getDb().prepare('SELECT resolved_json FROM run_scope WHERE run_id = ?').get(runId) as
    | { resolved_json: string }
    | undefined;
  return row ? (JSON.parse(row.resolved_json) as ResolvedScope) : null;
}

function runConfig(runId: string): { name: string | null; cfg: Partial<RunConfig> } | null {
  const run = getDb().prepare('SELECT name, config_json FROM runs WHERE id = ?').get(runId) as
    | { name: string | null; config_json: string }
    | undefined;
  if (!run) return null;
  let cfg: Partial<RunConfig> = {};
  try {
    const parsed = JSON.parse(run.config_json) as Partial<RunConfig> & { config?: Partial<RunConfig> };
    cfg = parsed.config ?? parsed;
  } catch {
    cfg = {};
  }
  return { name: run.name, cfg };
}

/** User IDs this extraction was scoped to: resolved scope first, then the stored run config. */
export function scopedUserIds(runId: string): string[] {
  const resolved = getRunScope(runId)?.userIds;
  if (resolved?.length) return resolved;
  return runConfig(runId)?.cfg.scope?.userIds ?? [];
}

/**
 * Persona this extraction stands for: a user-scoped run named "User persona - X", or the common
 * job title of the scoped users. Full-org runs are not treated as a single persona.
 */
export function personaFromRunId(runId: string): string | null {
  const run = runConfig(runId);
  if (!run) return null;
  const scope = run.cfg.scope;
  const userIds = scope?.userIds ?? [];
  const users = scope?.users ?? [];
  if (!userIds.length && !users.length) return null;
  const fromName = personaNameFromRun(run.name);
  if (fromName) return fromName;
  if (userIds.length) {
    const placeholders = userIds.map(() => '?').join(',');
    const dbUsers = getDb()
      .prepare(`SELECT name, title FROM sf_users WHERE run_id = ? AND id IN (${placeholders})`)
      .all(runId, ...userIds) as Array<{ name: string; title: string | null }>;
    if (dbUsers.length) return personaNameFromRun(suggestRunName(dbUsers));
  }
  return personaNameFromRun(suggestRunName(users));
}
