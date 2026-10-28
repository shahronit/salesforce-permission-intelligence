import { describe, expect, it } from 'vitest';
import { resolvePublicGroupMembership } from '../src/analysis/publicGroups.js';
import { createFixtureGateway } from '../src/salesforce/fixtureGateway.js';
import { getUserPublicGroups } from '../src/salesforce/scopeLookups.js';

describe('resolvePublicGroupMembership', () => {
  const base = {
    roles: [
      { id: 'R_CHILD', name: 'Rep', parentRoleId: 'R_PARENT' },
      { id: 'R_PARENT', name: 'Manager', parentRoleId: null },
    ],
    groups: [
      { id: 'G_DIRECT', name: 'Direct Group', developerName: 'Direct_Group', type: 'Regular', relatedId: null },
      { id: 'G_OUTER', name: 'Outer Group', developerName: 'Outer_Group', type: 'Regular', relatedId: null },
      { id: 'G_ROLE_SUBS', name: null, developerName: 'Mgr_Subs', type: 'RoleAndSubordinates', relatedId: 'R_PARENT' },
      { id: 'G_ROLE_ONLY', name: null, developerName: 'Mgr', type: 'Role', relatedId: 'R_PARENT' },
      { id: 'G_ROLE_TEAM', name: 'Manager Team', developerName: 'Manager_Team', type: 'Regular', relatedId: null },
      { id: 'G_SUBS_TEAM', name: 'Hierarchy Team', developerName: 'Hierarchy_Team', type: 'Regular', relatedId: null },
      { id: 'G_ORG', name: null, developerName: 'AllInternalUsers', type: 'Organization', relatedId: null },
      { id: 'G_EVERYONE', name: 'Everyone', developerName: 'Everyone', type: 'Regular', relatedId: null },
      { id: 'G_QUEUE', name: 'Support Queue', developerName: 'Support_Queue', type: 'Queue', relatedId: null },
    ],
    members: [
      { groupId: 'G_DIRECT', userOrGroupId: 'U1' },
      { groupId: 'G_OUTER', userOrGroupId: 'G_DIRECT' },
      { groupId: 'G_ROLE_TEAM', userOrGroupId: 'G_ROLE_ONLY' },
      { groupId: 'G_SUBS_TEAM', userOrGroupId: 'G_ROLE_SUBS' },
      { groupId: 'G_EVERYONE', userOrGroupId: 'G_ORG' },
      { groupId: 'G_QUEUE', userOrGroupId: 'U1' },
    ],
  };

  it('resolves direct, nested, role-and-subordinates, and All Internal Users membership', () => {
    const rows = resolvePublicGroupMembership({
      ...base,
      users: [{ id: 'U1', name: 'Rep User', username: 'rep@x', roleId: 'R_CHILD', userType: 'Standard' }],
    });
    const byGroup = Object.fromEntries(rows.map((r) => [r.groupName, r]));
    expect(Object.keys(byGroup).sort()).toEqual(['Direct Group', 'Everyone', 'Hierarchy Team', 'Outer Group']);
    expect(byGroup['Direct Group']).toMatchObject({ membership: 'Direct', via: '' });
    expect(byGroup['Outer Group']).toMatchObject({ membership: 'Indirect', via: 'Direct Group' });
    expect(byGroup['Hierarchy Team'].via).toBe('Role and subordinates: Manager');
    expect(byGroup['Everyone'].via).toBe('All Internal Users');
  });

  it('applies Role groups only to users in exactly that role, and skips All Internal Users for external users', () => {
    const rows = resolvePublicGroupMembership({
      ...base,
      users: [{ id: 'U2', name: 'Manager User', username: 'mgr@x', roleId: 'R_PARENT', userType: 'PowerPartner' }],
    });
    expect(rows.map((r) => r.groupName).sort()).toEqual(['Hierarchy Team', 'Manager Team']);
  });

  it('terminates on cyclic group nesting', () => {
    const rows = resolvePublicGroupMembership({
      users: [{ id: 'U1', name: 'A', username: 'a', roleId: null, userType: 'Standard' }],
      roles: [],
      groups: [
        { id: 'GA', name: 'A', developerName: 'A', type: 'Regular', relatedId: null },
        { id: 'GB', name: 'B', developerName: 'B', type: 'Regular', relatedId: null },
      ],
      members: [
        { groupId: 'GA', userOrGroupId: 'U1' },
        { groupId: 'GB', userOrGroupId: 'GA' },
        { groupId: 'GA', userOrGroupId: 'GB' },
      ],
    });
    expect(rows.map((r) => r.groupName).sort()).toEqual(['A', 'B']);
  });
});

describe('getUserPublicGroups (fixture)', () => {
  it('reads only the relevant part of the group graph and returns groups with members', async () => {
    const res = await getUserPublicGroups(createFixtureGateway(), 'fixtureSandbox', ['005000000000001AAA']);
    const names = res.groups.map((g) => g.name);
    expect(names).toEqual(['All Staff', 'Revenue Org', 'Sales Leadership', 'Sales Public Group']);
    const revenue = res.memberships.find((m) => m.groupName === 'Revenue Org')!;
    expect(revenue.via).toBe('Role and subordinates: Sales Manager > Sales Leadership');
  });

  it('rejects malformed user IDs', async () => {
    await expect(getUserPublicGroups(createFixtureGateway(), 'fixtureSandbox', ["x' OR Id != '"])).rejects.toThrow(/Invalid Salesforce ID/);
  });
});
