import { describe, expect, it } from 'vitest';
import { runConfigSchema } from '@spi/shared';
import { buildScopedSoql } from '../src/jobs/scope.js';
import { createFixtureGateway } from '../src/salesforce/fixtureGateway.js';
import {
  escapeSoqlLike,
  escapeSoqlString,
  getAppScope,
  getUserPermissionSets,
  listApps,
  searchUsers,
  soqlInList,
} from '../src/salesforce/scopeLookups.js';
import { assertReadOnlySoql } from '../src/salesforce/soqlGuard.js';

describe('SOQL escaping', () => {
  it('escapes quotes and backslashes in string literals', () => {
    expect(escapeSoqlString("O'Brien\\x")).toBe("O\\'Brien\\\\x");
  });

  it('escapes LIKE wildcards', () => {
    expect(escapeSoqlLike("50%_o'k")).toBe("50\\%\\_o\\'k");
  });

  it('builds an IN list of escaped literals', () => {
    expect(soqlInList(['a', "b'c"])).toBe("'a','b\\'c'");
  });
});

describe('buildScopedSoql', () => {
  const base = 'SELECT Id FROM ObjectPermissions';

  it('returns the base query when there is no scope', () => {
    expect(buildScopedSoql(base, [['ParentId', null]])).toEqual([base]);
  });

  it('returns no queries when a filter matches nothing', () => {
    expect(buildScopedSoql(base, [['ParentId', ['0PS000000000001AAA']], ['SobjectType', []]])).toEqual([]);
  });

  it('ANDs filters and chunks the longest list', () => {
    const ids = Array.from({ length: 5 }, (_, i) => `0PS00000000000${i}AAA`);
    const out = buildScopedSoql(base, [['ParentId', ids], ['SobjectType', ['Account']]], 'IsActive = true', 2);
    expect(out).toHaveLength(3);
    for (const q of out) {
      expect(q).toMatch(/WHERE ParentId IN \(.+\) AND SobjectType IN \('Account'\) AND IsActive = true$/);
      expect(() => assertReadOnlySoql(q)).not.toThrow();
    }
  });
});

describe('scope lookups (fixture)', () => {
  const gw = createFixtureGateway();

  it('rejects short search terms', async () => {
    await expect(searchUsers(gw, 'fixtureSandbox', 'a')).rejects.toThrow(/at least 2/);
  });

  it('searches users by title, profile, or role', async () => {
    const users = await searchUsers(gw, 'fixtureSandbox', 'manager');
    expect(users.map((u) => u.name)).toEqual(['Jordan Chen']);
    expect(users[0].profileName).toBe('Custom Sales Manager');
  });

  it('treats LIKE wildcards in the search term literally', async () => {
    expect(await searchUsers(gw, 'fixtureSandbox', '%%')).toEqual([]);
  });

  it('groups a user’s permission sets by profile, direct, and group', async () => {
    const rep = await getUserPermissionSets(gw, 'fixtureSandbox', ['005000000000001AAA']);
    expect(rep.direct.map((p) => p.name)).toEqual(['Sales_Base']);
    expect(rep.profiles.map((p) => p.profileName)).toEqual(['Custom Sales User']);
    expect(rep.groups).toEqual([]);

    const mgr = await getUserPermissionSets(gw, 'fixtureSandbox', ['005000000000002AAA']);
    expect(mgr.groups).toHaveLength(1);
    expect(mgr.groups[0].aggregatePermissionSetId).toBe('0PS000000000002AAA');
    expect(mgr.groups[0].components.map((c) => c.name).sort()).toEqual(['Sales_Base', 'Sales_Manager_Plus']);
  });

  it('rejects malformed user IDs', async () => {
    await expect(getUserPermissionSets(gw, 'fixtureSandbox', ["x' OR Id != '"])).rejects.toThrow(/Invalid Salesforce ID/);
  });

  it('lists apps with their TabSet application IDs', async () => {
    const apps = await listApps(gw, 'fixtureSandbox');
    expect(apps.find((a) => a.developerName === 'Sales_Console')?.applicationId).toBe('02u000000000001AAA');
  });

  it('resolves app tabs to objects and reports unmapped tabs', async () => {
    const preview = await getAppScope(gw, 'fixtureSandbox', '06m000000000001AAA');
    expect(preview.objectApiNames).toEqual(['Account']);
    expect(preview.tabNames).toEqual(['standard-home', 'standard-Account']);
    expect(preview.unmappedTabs).toEqual(['Home']);
    expect(preview.visibilityCount).toBe(2);
  });
});

describe('runConfigSchema scope validation', () => {
  it('requires permission sets when users are selected', () => {
    const res = runConfigSchema.safeParse({
      environmentIds: ['env'],
      scope: { userIds: ['005000000000001AAA'], permissionSetIds: [] },
    });
    expect(res.success).toBe(false);
  });

  it('rejects non-API-name objects', () => {
    const res = runConfigSchema.safeParse({
      environmentIds: ['env'],
      scope: {
        app: { definitionId: '06m000000000001AAA', developerName: 'X', label: 'X', objectApiNames: ["Account') OR ("] },
      },
    });
    expect(res.success).toBe(false);
  });
});
