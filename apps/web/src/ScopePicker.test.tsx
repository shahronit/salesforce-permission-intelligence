import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ScopePicker, { EMPTY_SCOPE, scopeProblem, toRunScope, type ScopeState } from './pages/ScopePicker';

const USERS = {
  users: [
    {
      id: '005000000000002AAA',
      name: 'Jordan Chen',
      username: 'sales.mgr@example.test',
      title: 'Sales Manager',
      department: 'Sales',
      profileName: 'Custom Sales Manager',
      roleName: 'Sales Manager',
      isActive: true,
    },
  ],
};

const PERMISSION_SETS = {
  profiles: [{ id: '0PS000000000009AAA', name: 'X00e000000000002AAA', label: 'Custom Sales Manager', profileName: 'Custom Sales Manager', userIds: [] }],
  direct: [],
  groups: [
    {
      groupId: '0PG000000000001AAA',
      developerName: 'Sales_Managers',
      label: 'Sales Managers',
      aggregatePermissionSetId: '0PS000000000002AAA',
      aggregateName: 'Sales_Managers',
      userIds: [],
      components: [{ id: '0PS000000000001AAA', name: 'Sales_Base', label: 'Sales Base' }],
    },
  ],
};

const PUBLIC_GROUPS = {
  groups: [
    {
      groupId: '00G000000000002AAA',
      name: 'Sales Leadership',
      developerName: 'Sales_Leadership',
      members: [{ userId: '005000000000002AAA', userName: 'Jordan Chen', membership: 'Indirect', via: 'Role and subordinates: Sales Manager' }],
    },
  ],
  memberships: [],
};

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

let latest: ScopeState = EMPTY_SCOPE;
function Harness() {
  const [value, setValue] = useState<ScopeState>(EMPTY_SCOPE);
  latest = value;
  return <ScopePicker envId="env_1" value={value} onChange={setValue} />;
}

describe('ScopePicker', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('searches users and pre-selects every permission set they hold', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/users/search')) return json(USERS);
      if (url.includes('/users/permission-sets')) return json(PERMISSION_SETS);
      if (url.includes('/users/public-groups')) return json(PUBLIC_GROUPS);
      return json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Harness />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText('Search users'), { target: { value: 'manager' } });
    const select = await screen.findByLabelText('Select Jordan Chen', {}, { timeout: 3000 });
    expect(fetchMock.mock.calls[0][0]).toContain('/api/environments/env_1/users/search?q=manager');
    fireEvent.click(select);

    await screen.findByText('Permission set groups');
    await screen.findByText('Sales Leadership');
    expect(screen.getByText('Via Role and subordinates: Sales Manager')).toBeTruthy();
    await waitFor(() => expect(Object.keys(latest.permissionSets).sort()).toEqual(['0PS000000000001AAA', '0PS000000000002AAA', '0PS000000000009AAA']));

    const scope = toRunScope(latest, '00D000000000001AAA');
    expect(scope?.userIds).toEqual(['005000000000002AAA']);
    expect(scope?.profileNames).toEqual(['Custom Sales Manager']);
    expect(scope?.app).toBeNull();

    fireEvent.click(screen.getByText('Clear'));
    await waitFor(() => expect(scopeProblem(latest)).toMatch(/at least one permission set/));
  });

  it('produces no scope when nothing is selected', () => {
    expect(toRunScope(EMPTY_SCOPE, null)).toBeNull();
  });
});
