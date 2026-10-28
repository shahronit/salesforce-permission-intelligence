export type GraphUser = { id: string; name: string | null; username: string | null; roleId: string | null; userType: string | null };
export type GraphRole = { id: string; name: string | null; parentRoleId: string | null };
export type GraphGroup = { id: string; name: string | null; developerName: string | null; type: string | null; relatedId: string | null };
export type GraphMember = { groupId: string; userOrGroupId: string };

export type GroupGraph = {
  users: GraphUser[];
  roles: GraphRole[];
  groups: GraphGroup[];
  members: GraphMember[];
};

export type PublicGroupMembership = {
  userId: string;
  username: string | null;
  userName: string | null;
  groupId: string;
  groupName: string | null;
  groupDeveloperName: string | null;
  membership: 'Direct' | 'Indirect';
  /** Human-readable chain of containers between the user and the group; empty for direct membership. */
  via: string;
};

const ROLE_SUBORDINATE_TYPES = new Set(['RoleAndSubordinates', 'RoleAndSubordinatesInternal']);
const MAX_DEPTH = 10;

function groupLabel(g: GraphGroup, roles: Map<string, GraphRole>) {
  const roleName = g.relatedId ? roles.get(g.relatedId)?.name ?? g.relatedId : null;
  if (g.type === 'Role') return `Role: ${roleName ?? g.name ?? g.id}`;
  if (g.type && ROLE_SUBORDINATE_TYPES.has(g.type)) {
    return `Role and subordinates${g.type.endsWith('Internal') ? ' (internal)' : ''}: ${roleName ?? g.name ?? g.id}`;
  }
  if (g.type === 'Organization') return 'All Internal Users';
  return g.name ?? g.developerName ?? g.id;
}

/**
 * Resolves which public groups (Group.Type = 'Regular') each user belongs to, directly or through
 * nested groups, role groups, role-and-subordinate groups, and the All Internal Users group.
 */
export function resolvePublicGroupMembership(graph: GroupGraph): PublicGroupMembership[] {
  const roles = new Map(graph.roles.map((r) => [r.id, r]));
  const groups = new Map(graph.groups.map((g) => [g.id, g]));
  const parentsOf = new Map<string, string[]>();
  for (const m of graph.members) {
    const list = parentsOf.get(m.userOrGroupId) ?? [];
    list.push(m.groupId);
    parentsOf.set(m.userOrGroupId, list);
  }
  const roleGroups = graph.groups.filter((g) => g.type === 'Role' || (g.type && ROLE_SUBORDINATE_TYPES.has(g.type)));
  const orgGroups = graph.groups.filter((g) => g.type === 'Organization');

  const out: PublicGroupMembership[] = [];
  for (const user of graph.users) {
    const ancestors = new Set<string>();
    for (let id = user.roleId, guard = 0; id && !ancestors.has(id) && guard < 100; guard++) {
      ancestors.add(id);
      id = roles.get(id)?.parentRoleId ?? null;
    }
    // Each queue entry is a container the user is (implicitly) a member of, plus the chain that led there.
    const queue: Array<{ id: string; via: string[]; depth: number }> = [{ id: user.id, via: [], depth: 0 }];
    for (const g of roleGroups) {
      if (!g.relatedId) continue;
      const applies = g.type === 'Role' ? g.relatedId === user.roleId : ancestors.has(g.relatedId);
      if (applies) queue.push({ id: g.id, via: [groupLabel(g, roles)], depth: 1 });
    }
    if (user.userType === 'Standard') {
      for (const g of orgGroups) queue.push({ id: g.id, via: [groupLabel(g, roles)], depth: 1 });
    }

    const seen = new Set(queue.map((q) => q.id));
    while (queue.length) {
      const cur = queue.shift()!;
      if (cur.depth > MAX_DEPTH) continue;
      for (const parentId of parentsOf.get(cur.id) ?? []) {
        if (seen.has(parentId)) continue;
        seen.add(parentId);
        const g = groups.get(parentId);
        if (g?.type === 'Regular') {
          out.push({
            userId: user.id,
            username: user.username,
            userName: user.name,
            groupId: parentId,
            groupName: g.name,
            groupDeveloperName: g.developerName,
            membership: cur.via.length ? 'Indirect' : 'Direct',
            via: cur.via.join(' > '),
          });
        }
        const label = g ? groupLabel(g, roles) : parentId;
        queue.push({ id: parentId, via: [...cur.via, label], depth: cur.depth + 1 });
      }
    }
  }
  return out.sort(
    (a, b) =>
      (a.userName ?? '').localeCompare(b.userName ?? '') ||
      (a.membership === b.membership ? 0 : a.membership === 'Direct' ? -1 : 1) ||
      (a.groupName ?? '').localeCompare(b.groupName ?? ''),
  );
}
