import { SF_API_NAME_PATTERN, SF_ID_PATTERN } from '@spi/shared';
import type { QueryRecord, SalesforceGateway } from './types.js';
import { chunk } from './soqlGuard.js';
import { resolvePublicGroupMembership, type GroupGraph } from '../analysis/publicGroups.js';

/** Escapes a value for use inside a single-quoted SOQL string literal. */
export function escapeSoqlString(value: string) {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** Escapes a value for use inside a single-quoted SOQL LIKE pattern. */
export function escapeSoqlLike(value: string) {
  return escapeSoqlString(value).replace(/%/g, '\\%').replace(/_/g, '\\_');
}

export function soqlInList(values: string[]) {
  return values.map((v) => `'${escapeSoqlString(v)}'`).join(',');
}

export function assertSfIds(ids: string[]) {
  for (const id of ids) {
    if (!SF_ID_PATTERN.test(id)) throw Object.assign(new Error(`Invalid Salesforce ID: ${id}`), { statusCode: 400 });
  }
  return ids;
}

export function assertApiNames(names: string[]) {
  for (const n of names) {
    if (!SF_API_NAME_PATTERN.test(n)) throw Object.assign(new Error(`Invalid API name: ${n}`), { statusCode: 400 });
  }
  return names;
}

/** Runs one query per chunk of `values` and concatenates the results. Returns [] for an empty list. */
export async function queryIn(
  gw: SalesforceGateway,
  alias: string,
  values: string[],
  build: (inList: string) => string,
  size = 200,
) {
  const out: QueryRecord[] = [];
  for (const part of chunk([...new Set(values)], size)) {
    out.push(...(await gw.query(alias, build(soqlInList(part)))));
  }
  return out;
}

function nested(rec: QueryRecord, ...path: string[]): unknown {
  let cur: unknown = rec;
  for (const p of path) {
    if (cur == null || typeof cur !== 'object') return null;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur ?? null;
}

const str = (v: unknown) => (v == null ? null : String(v));

export type UserSearchResult = {
  id: string;
  name: string;
  username: string;
  title: string | null;
  department: string | null;
  profileName: string | null;
  roleName: string | null;
  isActive: boolean;
};

export async function searchUsers(gw: SalesforceGateway, alias: string, term: string, includeInactive = false) {
  const q = term.trim();
  if (q.length < 2) throw Object.assign(new Error('Enter at least 2 characters to search'), { statusCode: 400 });
  if (q.length > 80) throw Object.assign(new Error('Search term is too long'), { statusCode: 400 });
  const like = `'%${escapeSoqlLike(q)}%'`;
  const fields = ['Name', 'Username', 'Title', 'Department', 'Profile.Name', 'UserRole.Name'];
  const match = `(${fields.map((f) => `${f} LIKE ${like}`).join(' OR ')})`;
  const active = includeInactive ? '' : ' AND IsActive = true';
  const soql =
    'SELECT Id, Name, Username, Title, Department, Profile.Name, UserRole.Name, IsActive FROM User ' +
    `WHERE ${match}${active} ORDER BY Name LIMIT 50`;
  const rows = await gw.query(alias, soql);
  return rows.map<UserSearchResult>((r) => ({
    id: String(r.Id),
    name: String(r.Name ?? ''),
    username: String(r.Username ?? ''),
    title: str(r.Title),
    department: str(r.Department),
    profileName: str(nested(r, 'Profile', 'Name')),
    roleName: str(nested(r, 'UserRole', 'Name')),
    isActive: r.IsActive === true || r.IsActive === 'true',
  }));
}

export type ScopedPermissionSet = { id: string; name: string; label: string; userIds: string[] };
export type UserPermissionSets = {
  profiles: Array<ScopedPermissionSet & { profileName: string | null }>;
  direct: ScopedPermissionSet[];
  groups: Array<{
    groupId: string;
    developerName: string | null;
    label: string;
    aggregatePermissionSetId: string;
    aggregateName: string;
    userIds: string[];
    components: Array<{ id: string; name: string; label: string }>;
  }>;
};

export async function getUserPermissionSets(gw: SalesforceGateway, alias: string, userIds: string[]) {
  assertSfIds(userIds);
  const out: UserPermissionSets = { profiles: [], direct: [], groups: [] };
  if (!userIds.length) return out;
  const assignments = await queryIn(
    gw,
    alias,
    userIds,
    (ids) =>
      'SELECT Id, AssigneeId, PermissionSetId, PermissionSet.Name, PermissionSet.Label, PermissionSet.IsOwnedByProfile, ' +
      'PermissionSet.Profile.Name, PermissionSetGroupId, PermissionSetGroup.DeveloperName, PermissionSetGroup.MasterLabel ' +
      `FROM PermissionSetAssignment WHERE AssigneeId IN (${ids})`,
  );

  const profiles = new Map<string, UserPermissionSets['profiles'][number]>();
  const direct = new Map<string, ScopedPermissionSet>();
  const groups = new Map<string, UserPermissionSets['groups'][number]>();
  for (const a of assignments) {
    const psId = String(a.PermissionSetId);
    const userId = String(a.AssigneeId);
    const name = String(nested(a, 'PermissionSet', 'Name') ?? psId);
    const label = String(nested(a, 'PermissionSet', 'Label') ?? name);
    const owned = nested(a, 'PermissionSet', 'IsOwnedByProfile');
    if (a.PermissionSetGroupId) {
      const gid = String(a.PermissionSetGroupId);
      const g = groups.get(gid) ?? {
        groupId: gid,
        developerName: str(nested(a, 'PermissionSetGroup', 'DeveloperName')),
        label: String(nested(a, 'PermissionSetGroup', 'MasterLabel') ?? nested(a, 'PermissionSetGroup', 'DeveloperName') ?? label),
        aggregatePermissionSetId: psId,
        aggregateName: name,
        userIds: [],
        components: [],
      };
      if (!g.userIds.includes(userId)) g.userIds.push(userId);
      groups.set(gid, g);
    } else if (owned === true || owned === 'true') {
      const p = profiles.get(psId) ?? {
        id: psId,
        name,
        label: String(nested(a, 'PermissionSet', 'Profile', 'Name') ?? label),
        profileName: str(nested(a, 'PermissionSet', 'Profile', 'Name')),
        userIds: [],
      };
      if (!p.userIds.includes(userId)) p.userIds.push(userId);
      profiles.set(psId, p);
    } else {
      const d = direct.get(psId) ?? { id: psId, name, label, userIds: [] };
      if (!d.userIds.includes(userId)) d.userIds.push(userId);
      direct.set(psId, d);
    }
  }

  if (groups.size) {
    const comps = await queryIn(
      gw,
      alias,
      [...groups.keys()],
      (ids) =>
        'SELECT Id, PermissionSetGroupId, PermissionSetId, PermissionSet.Name, PermissionSet.Label ' +
        `FROM PermissionSetGroupComponent WHERE PermissionSetGroupId IN (${ids})`,
    );
    for (const c of comps) {
      const g = groups.get(String(c.PermissionSetGroupId));
      if (!g) continue;
      const id = String(c.PermissionSetId);
      const name = String(nested(c, 'PermissionSet', 'Name') ?? id);
      g.components.push({ id, name, label: String(nested(c, 'PermissionSet', 'Label') ?? name) });
    }
  }

  out.profiles = [...profiles.values()];
  out.direct = [...direct.values()].sort((a, b) => a.label.localeCompare(b.label));
  out.groups = [...groups.values()].sort((a, b) => a.label.localeCompare(b.label));
  return out;
}

export type AppSummary = {
  definitionId: string;
  applicationId: string | null;
  developerName: string;
  label: string;
  namespacePrefix: string | null;
  uiType: string | null;
};

export async function listApps(gw: SalesforceGateway, alias: string) {
  const defs = await gw.query(
    alias,
    'SELECT DurableId, DeveloperName, Label, NamespacePrefix, UiType FROM AppDefinition ORDER BY Label',
  );
  const menu = await gw.query(
    alias,
    "SELECT ApplicationId, Name, NamespacePrefix FROM AppMenuItem WHERE Type = 'TabSet'",
  );
  const key = (name: unknown, ns: unknown) => `${ns ?? ''}::${name ?? ''}`;
  const byName = new Map(menu.map((m) => [key(m.Name, m.NamespacePrefix), String(m.ApplicationId)]));
  const appIds = new Set(menu.map((m) => String(m.ApplicationId)));
  return defs.map<AppSummary>((d) => {
    const definitionId = String(d.DurableId);
    // AppDefinition (06m) and the TabSet application (02u) share the same ID body.
    const swapped = `02u${definitionId.slice(3)}`;
    const applicationId =
      byName.get(key(d.DeveloperName, d.NamespacePrefix)) ?? (appIds.has(swapped) ? swapped : null);
    return {
      definitionId,
      applicationId,
      developerName: String(d.DeveloperName),
      label: String(d.Label ?? d.DeveloperName),
      namespacePrefix: str(d.NamespacePrefix),
      uiType: str(d.UiType),
    };
  });
}

export type AppScopePreview = {
  app: AppSummary;
  tabs: Array<{ tabDefinitionId: string; name: string | null; label: string | null; sobjectName: string | null; mapped: boolean }>;
  objectApiNames: string[];
  tabNames: string[];
  unmappedTabs: string[];
  visibilityCount: number | null;
  visibilityError: string | null;
};

export async function getAppScope(gw: SalesforceGateway, alias: string, definitionId: string): Promise<AppScopePreview> {
  assertSfIds([definitionId]);
  const apps = await listApps(gw, alias);
  const app = apps.find((a) => a.definitionId === definitionId);
  if (!app) throw Object.assign(new Error('App not found in this org'), { statusCode: 404 });

  const members = await gw.query(
    alias,
    `SELECT TabDefinitionId, SortOrder FROM AppTabMember WHERE AppDefinitionId = '${escapeSoqlString(definitionId)}'`,
  );
  const tabIds = members
    .sort((a, b) => Number(a.SortOrder ?? 0) - Number(b.SortOrder ?? 0))
    .map((m) => String(m.TabDefinitionId));
  const defs = await queryIn(
    gw,
    alias,
    tabIds,
    (ids) => `SELECT Name, DurableId, SobjectName, Label FROM TabDefinition WHERE DurableId IN (${ids})`,
  );
  const defById = new Map(defs.map((d) => [String(d.DurableId), d]));

  const candidateObjects = [
    ...new Set(
      defs
        .map((d) => str(d.SobjectName))
        .filter((n): n is string => !!n && SF_API_NAME_PATTERN.test(n)),
    ),
  ];
  const entities = await queryIn(
    gw,
    alias,
    candidateObjects,
    (names) => `SELECT QualifiedApiName FROM EntityDefinition WHERE QualifiedApiName IN (${names})`,
  );
  const realObjects = new Set(entities.map((e) => String(e.QualifiedApiName)));

  const tabs = tabIds.map((id) => {
    const d = defById.get(id);
    const sobjectName = d ? str(d.SobjectName) : null;
    return {
      tabDefinitionId: id,
      name: d ? str(d.Name) : null,
      label: d ? str(d.Label) : null,
      sobjectName,
      mapped: !!sobjectName && realObjects.has(sobjectName),
    };
  });

  let visibilityCount: number | null = null;
  let visibilityError: string | null = null;
  if (app.applicationId) {
    try {
      const vis = await gw.query(
        alias,
        `SELECT Id, ParentId FROM SetupEntityAccess WHERE SetupEntityType = 'TabSet' AND SetupEntityId = '${escapeSoqlString(app.applicationId)}'`,
      );
      visibilityCount = vis.length;
    } catch (err) {
      visibilityError = err instanceof Error ? err.message : String(err);
    }
  } else {
    visibilityError = 'Application (TabSet) ID could not be resolved from AppMenuItem';
  }

  return {
    app,
    tabs,
    objectApiNames: [...new Set(tabs.filter((t) => t.mapped).map((t) => t.sobjectName!))],
    tabNames: tabs.map((t) => t.name).filter((n): n is string => !!n && /^[A-Za-z0-9_\-]+$/.test(n)),
    unmappedTabs: tabs.filter((t) => !t.mapped).map((t) => t.label ?? t.name ?? t.tabDefinitionId),
    visibilityCount,
    visibilityError,
  };
}

const GROUP_FIELDS = 'Id, Name, DeveloperName, Type, RelatedId';
const MAX_NESTING = 10;

export type GroupGraphRecords = { users: QueryRecord[]; roles: QueryRecord[]; groups: QueryRecord[]; members: QueryRecord[] };

/**
 * Reads only the part of the group graph that can contain the given users: their roles and every
 * ancestor role, role-based groups, All Internal Users, and each level of GroupMember above those.
 */
export async function fetchGroupGraph(gw: SalesforceGateway, alias: string, userIds: string[]): Promise<GroupGraphRecords> {
  assertSfIds(userIds);
  const users = await queryIn(
    gw,
    alias,
    userIds,
    (ids) => `SELECT Id, Name, Username, UserRoleId, UserType FROM User WHERE Id IN (${ids})`,
  );

  const roles: QueryRecord[] = [];
  const seenRoles = new Set<string>();
  let roleFrontier = [...new Set(users.map((u) => u.UserRoleId).filter(Boolean).map(String))];
  for (let depth = 0; roleFrontier.length && depth < 100; depth++) {
    roleFrontier.forEach((id) => seenRoles.add(id));
    const rows = await queryIn(gw, alias, roleFrontier, (ids) => `SELECT Id, Name, DeveloperName, ParentRoleId FROM UserRole WHERE Id IN (${ids})`);
    roles.push(...rows);
    roleFrontier = [...new Set(rows.map((r) => r.ParentRoleId).filter(Boolean).map(String))].filter((id) => !seenRoles.has(id));
  }

  const groups = new Map<string, QueryRecord>();
  const addGroups = (rows: QueryRecord[]) => rows.forEach((g) => groups.set(String(g.Id), g));
  addGroups(await queryIn(gw, alias, [...seenRoles], (ids) => `SELECT ${GROUP_FIELDS} FROM Group WHERE RelatedId IN (${ids})`));
  addGroups(await gw.query(alias, `SELECT ${GROUP_FIELDS} FROM Group WHERE Type = 'Organization'`));

  const members: QueryRecord[] = [];
  const visited = new Set<string>();
  let frontier = [...userIds, ...groups.keys()];
  for (let depth = 0; frontier.length && depth < MAX_NESTING; depth++) {
    frontier.forEach((id) => visited.add(id));
    const rows = await queryIn(gw, alias, frontier, (ids) => `SELECT Id, GroupId, UserOrGroupId FROM GroupMember WHERE UserOrGroupId IN (${ids})`);
    members.push(...rows);
    frontier = [...new Set(rows.map((m) => String(m.GroupId)))].filter((id) => !visited.has(id));
  }

  const missing = [...new Set(members.map((m) => String(m.GroupId)))].filter((id) => !groups.has(id));
  addGroups(await queryIn(gw, alias, missing, (ids) => `SELECT ${GROUP_FIELDS} FROM Group WHERE Id IN (${ids})`));

  return { users, roles, groups: [...groups.values()], members };
}

export function toGroupGraph(records: GroupGraphRecords): GroupGraph {
  return {
    users: records.users.map((u) => ({
      id: String(u.Id),
      name: str(u.Name),
      username: str(u.Username),
      roleId: str(u.UserRoleId),
      userType: str(u.UserType),
    })),
    roles: records.roles.map((r) => ({ id: String(r.Id), name: str(r.Name), parentRoleId: str(r.ParentRoleId) })),
    groups: records.groups.map((g) => ({
      id: String(g.Id),
      name: str(g.Name),
      developerName: str(g.DeveloperName),
      type: str(g.Type),
      relatedId: str(g.RelatedId),
    })),
    members: records.members.map((m) => ({ groupId: String(m.GroupId), userOrGroupId: String(m.UserOrGroupId) })),
  };
}

export async function getUserPublicGroups(gw: SalesforceGateway, alias: string, userIds: string[]) {
  const memberships = resolvePublicGroupMembership(toGroupGraph(await fetchGroupGraph(gw, alias, userIds)));
  const byGroup = new Map<
    string,
    { groupId: string; name: string | null; developerName: string | null; members: Array<{ userId: string; userName: string | null; membership: string; via: string }> }
  >();
  for (const m of memberships) {
    const g = byGroup.get(m.groupId) ?? { groupId: m.groupId, name: m.groupName, developerName: m.groupDeveloperName, members: [] };
    g.members.push({ userId: m.userId, userName: m.userName, membership: m.membership, via: m.via });
    byGroup.set(m.groupId, g);
  }
  return {
    groups: [...byGroup.values()].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '')),
    memberships,
  };
}
