import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { RunScope } from '@spi/shared';
import { api } from '../api';
import { Button, Card, ErrorBanner } from '../components';

export type ScopeUser = {
  id: string;
  name: string;
  username: string;
  title: string | null;
  department: string | null;
  profileName: string | null;
  roleName: string | null;
  isActive: boolean;
};

type PsItem = { id: string; name: string; label: string; userIds: string[] };
export type UserPermissionSets = {
  profiles: Array<PsItem & { profileName: string | null }>;
  direct: PsItem[];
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

export type AppSummary = {
  definitionId: string;
  applicationId: string | null;
  developerName: string;
  label: string;
  namespacePrefix: string | null;
  uiType: string | null;
};

export type AppScopePreview = {
  app: AppSummary;
  tabs: Array<{ tabDefinitionId: string; name: string | null; label: string | null; sobjectName: string | null; mapped: boolean }>;
  objectApiNames: string[];
  tabNames: string[];
  unmappedTabs: string[];
  visibilityCount: number | null;
  visibilityError: string | null;
};

export type UserPublicGroups = {
  groups: Array<{
    groupId: string;
    name: string | null;
    developerName: string | null;
    members: Array<{ userId: string; userName: string | null; membership: 'Direct' | 'Indirect'; via: string }>;
  }>;
};

/** One selectable permission set, keyed by its PermissionSet ID. */
export type PsChoice = { id: string; name: string; label: string; kind: 'profile' | 'direct' | 'group' | 'component'; profileName?: string | null };

export type ScopeState = {
  users: ScopeUser[];
  permissionSets: Record<string, PsChoice>;
  psLoadedFor: string;
  useApp: boolean;
  app: AppScopePreview | null;
};

export const EMPTY_SCOPE: ScopeState = { users: [], permissionSets: {}, psLoadedFor: '', useApp: false, app: null };

export function allChoices(data: UserPermissionSets | undefined): PsChoice[] {
  if (!data) return [];
  const out: PsChoice[] = [];
  for (const p of data.profiles) out.push({ id: p.id, name: p.name, label: p.label, kind: 'profile', profileName: p.profileName });
  for (const d of data.direct) out.push({ id: d.id, name: d.name, label: d.label, kind: 'direct' });
  for (const g of data.groups) {
    out.push({ id: g.aggregatePermissionSetId, name: g.aggregateName, label: g.label, kind: 'group' });
    for (const c of g.components) out.push({ id: c.id, name: c.name, label: c.label, kind: 'component' });
  }
  return out;
}

const API_NAME = /^[A-Za-z0-9_]+$/;

export function toRunScope(state: ScopeState, orgId: string | null): RunScope | null {
  const choices = Object.values(state.permissionSets);
  const app = state.useApp ? state.app : null;
  if (!state.users.length && !app) return null;
  return {
    orgId,
    userIds: state.users.map((u) => u.id),
    users: state.users.map((u) => ({ id: u.id, name: u.name, username: u.username })),
    permissionSetIds: state.users.length ? choices.map((c) => c.id) : [],
    permissionSetNames: state.users.length ? choices.map((c) => c.name).filter((n) => API_NAME.test(n)) : [],
    profileNames: state.users.length
      ? choices.filter((c) => c.kind === 'profile' && c.profileName).map((c) => c.profileName as string)
      : [],
    app: app
      ? {
          definitionId: app.app.definitionId,
          applicationId: app.app.applicationId,
          developerName: app.app.developerName,
          label: app.app.label,
          objectApiNames: app.objectApiNames,
          tabNames: app.tabNames,
        }
      : null,
  };
}

export function scopeProblem(state: ScopeState): string | null {
  if (state.users.length && !Object.keys(state.permissionSets).length) {
    return 'Select at least one permission set for the selected users, or remove the users.';
  }
  if (state.useApp && !state.app) return 'Choose an app, or turn off the app filter.';
  return null;
}

function useDebounced<T>(value: T, ms: number) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export default function ScopePicker({
  envId,
  value,
  onChange,
}: {
  envId: string;
  value: ScopeState;
  onChange: (next: ScopeState | ((cur: ScopeState) => ScopeState)) => void;
}) {
  const [term, setTerm] = useState('');
  const [includeInactive, setIncludeInactive] = useState(false);
  const q = useDebounced(term.trim(), 350);

  const search = useQuery({
    queryKey: ['scope-users', envId, q, includeInactive],
    queryFn: () =>
      api<{ users: ScopeUser[] }>(
        `/api/environments/${envId}/users/search?q=${encodeURIComponent(q)}&includeInactive=${includeInactive}`,
      ),
    enabled: q.length >= 2,
    retry: false,
  });

  const userKey = value.users.map((u) => u.id).sort().join(',');
  const psQuery = useQuery({
    queryKey: ['scope-ps', envId, userKey],
    queryFn: () => api<UserPermissionSets>(`/api/environments/${envId}/users/permission-sets?userIds=${userKey}`),
    enabled: userKey.length > 0,
    retry: false,
  });

  const groupsQuery = useQuery({
    queryKey: ['scope-public-groups', envId, userKey],
    queryFn: () => api<UserPublicGroups>(`/api/environments/${envId}/users/public-groups?userIds=${userKey}`),
    enabled: userKey.length > 0,
    retry: false,
  });

  useEffect(() => {
    if (!psQuery.data || value.psLoadedFor === userKey) return;
    const next: Record<string, PsChoice> = {};
    for (const c of allChoices(psQuery.data)) next[c.id] = c;
    onChange((cur) => ({ ...cur, permissionSets: next, psLoadedFor: userKey }));
  }, [psQuery.data, userKey, value.psLoadedFor, onChange]);

  const apps = useQuery({
    queryKey: ['scope-apps', envId],
    queryFn: () => api<{ apps: AppSummary[] }>(`/api/environments/${envId}/apps`),
    enabled: value.useApp,
    retry: false,
  });
  const [appId, setAppId] = useState(value.app?.app.definitionId ?? '');
  const appScope = useQuery({
    queryKey: ['scope-app', envId, appId],
    queryFn: () => api<AppScopePreview>(`/api/environments/${envId}/apps/${appId}/scope`),
    enabled: value.useApp && !!appId,
    retry: false,
  });
  useEffect(() => {
    if (appScope.data && appScope.data.app.definitionId !== value.app?.app.definitionId) {
      onChange((cur) => ({ ...cur, app: appScope.data! }));
    }
  }, [appScope.data, value.app, onChange]);

  const selectedIds = useMemo(() => new Set(value.users.map((u) => u.id)), [value.users]);
  const choices = allChoices(psQuery.data);

  const toggleUser = (u: ScopeUser) =>
    onChange((cur) => ({
      ...cur,
      users: cur.users.some((x) => x.id === u.id) ? cur.users.filter((x) => x.id !== u.id) : [...cur.users, u],
    }));
  const togglePs = (c: PsChoice) =>
    onChange((cur) => {
      const next = { ...cur.permissionSets };
      if (next[c.id]) delete next[c.id];
      else next[c.id] = c;
      return { ...cur, permissionSets: next };
    });

  const psRow = (c: PsChoice, indent = false) => (
    <label key={`${c.kind}-${c.id}`} className={`flex items-center gap-2 text-sm ${indent ? 'ml-6' : ''}`}>
      <input type="checkbox" checked={!!value.permissionSets[c.id]} onChange={() => togglePs(c)} />
      <span>
        {c.label} <span className="text-xs text-slate-500">({c.name})</span>
      </span>
    </label>
  );

  return (
    <div className="space-y-4">
      <Card>
        <h2 className="text-base font-semibold">1. Find the persona's users</h2>
        <p className="mt-1 text-sm text-slate-600">
          Search users in the org by name, username, title, department, profile, or role. This is a read-only lookup.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <label className="flex-1 text-sm">
            <span className="sr-only">Search users</span>
            <input
              aria-label="Search users"
              className="w-full rounded-md border border-slate-300 px-3 py-2"
              placeholder="e.g. Sales Manager, jordan, Service Cloud User"
              value={term}
              onChange={(e) => setTerm(e.target.value)}
            />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={includeInactive} onChange={() => setIncludeInactive((v) => !v)} />
            Include inactive users
          </label>
        </div>
        <ErrorBanner error={search.error as Error | null} />
        {q.length > 0 && q.length < 2 ? <p className="mt-2 text-xs text-slate-500">Enter at least 2 characters.</p> : null}
        {search.isFetching ? <p className="mt-2 text-sm text-slate-500">Searching…</p> : null}
        {search.data ? (
          <div className="mt-3 max-h-72 overflow-auto rounded-md border border-slate-200">
            <table className="spi-table">
              <thead>
                <tr>
                  <th>Select</th>
                  <th>Name</th>
                  <th>Username</th>
                  <th>Title</th>
                  <th>Department</th>
                  <th>Profile</th>
                  <th>Role</th>
                </tr>
              </thead>
              <tbody>
                {search.data.users.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-4 text-center text-slate-500">
                      No matching users
                    </td>
                  </tr>
                ) : (
                  search.data.users.map((u) => (
                    <tr key={u.id}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`Select ${u.name}`}
                          checked={selectedIds.has(u.id)}
                          onChange={() => toggleUser(u)}
                        />
                      </td>
                      <td>
                        {u.name}
                        {!u.isActive ? <span className="ml-1 text-xs text-slate-500">(inactive)</span> : null}
                      </td>
                      <td>{u.username}</td>
                      <td>{u.title ?? ''}</td>
                      <td>{u.department ?? ''}</td>
                      <td>{u.profileName ?? ''}</td>
                      <td>{u.roleName ?? ''}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        ) : null}
        {value.users.length ? (
          <div className="mt-3 flex flex-wrap gap-2">
            {value.users.map((u) => (
              <span key={u.id} className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-3 py-1 text-xs text-blue-900 ring-1 ring-blue-200">
                {u.name}
                <button type="button" aria-label={`Remove ${u.name}`} className="ml-1 font-bold" onClick={() => toggleUser(u)}>
                  ×
                </button>
              </span>
            ))}
          </div>
        ) : (
          <p className="mt-3 text-xs text-slate-500">No users selected. Leave empty to extract all permission sets.</p>
        )}
      </Card>

      {value.users.length ? (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold">2. Permission sets held by these users</h2>
            <div className="flex gap-2">
              <Button
                variant="secondary"
                onClick={() => onChange((cur) => ({ ...cur, permissionSets: Object.fromEntries(choices.map((c) => [c.id, c])) }))}
              >
                Select all
              </Button>
              <Button variant="secondary" onClick={() => onChange((cur) => ({ ...cur, permissionSets: {} }))}>
                Clear
              </Button>
            </div>
          </div>
          <ErrorBanner error={psQuery.error as Error | null} />
          {psQuery.isFetching ? <p className="mt-2 text-sm text-slate-500">Loading assignments…</p> : null}
          {psQuery.data ? (
            <div className="mt-3 grid gap-4 md:grid-cols-3">
              <div>
                <h3 className="mb-2 text-sm font-medium text-slate-700">Profile</h3>
                {psQuery.data.profiles.length ? choices.filter((c) => c.kind === 'profile').map((c) => psRow(c)) : <p className="text-xs text-slate-500">None</p>}
              </div>
              <div>
                <h3 className="mb-2 text-sm font-medium text-slate-700">Direct permission sets</h3>
                {psQuery.data.direct.length ? choices.filter((c) => c.kind === 'direct').map((c) => psRow(c)) : <p className="text-xs text-slate-500">None</p>}
              </div>
              <div>
                <h3 className="mb-2 text-sm font-medium text-slate-700">Permission set groups</h3>
                {psQuery.data.groups.length ? (
                  psQuery.data.groups.map((g) => (
                    <div key={g.groupId} className="mb-2">
                      {psRow({ id: g.aggregatePermissionSetId, name: g.aggregateName, label: g.label, kind: 'group' })}
                      {g.components.map((c) => psRow({ id: c.id, name: c.name, label: c.label, kind: 'component' }, true))}
                    </div>
                  ))
                ) : (
                  <p className="text-xs text-slate-500">None</p>
                )}
              </div>
            </div>
          ) : null}
          <p className="mt-3 text-xs text-slate-600">
            {Object.keys(value.permissionSets).length} of {choices.length} permission set(s) selected.
          </p>
        </Card>
      ) : null}

      {value.users.length ? (
        <Card>
          <h2 className="text-base font-semibold">Public groups these users belong to</h2>
          <p className="mt-1 text-sm text-slate-600">
            Includes direct membership and membership through nested groups, roles, and All Internal Users. Recorded in the run
            when "Roles and Public Groups" is selected in the Scope step.
          </p>
          <ErrorBanner error={groupsQuery.error as Error | null} />
          {groupsQuery.isFetching ? <p className="mt-2 text-sm text-slate-500">Loading public groups…</p> : null}
          {groupsQuery.data && !groupsQuery.isFetching ? (
            groupsQuery.data.groups.length ? (
              <div className="mt-3 max-h-72 overflow-auto rounded-md border border-slate-200">
                <table className="spi-table">
                  <thead>
                    <tr>
                      <th>Public group</th>
                      <th>API name</th>
                      <th>User</th>
                      <th>Membership</th>
                    </tr>
                  </thead>
                  <tbody>
                    {groupsQuery.data.groups.flatMap((g) =>
                      g.members.map((m) => (
                        <tr key={`${g.groupId}-${m.userId}`}>
                          <td>{g.name ?? g.developerName ?? g.groupId}</td>
                          <td>{g.developerName ?? ''}</td>
                          <td>{m.userName ?? m.userId}</td>
                          <td>{m.membership === 'Direct' ? 'Direct' : `Via ${m.via}`}</td>
                        </tr>
                      )),
                    )}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="mt-3 text-sm text-slate-500">These users are not in any public group.</p>
            )
          ) : null}
          {groupsQuery.data ? (
            <p className="mt-2 text-xs text-slate-600">{groupsQuery.data.groups.length} public group(s).</p>
          ) : null}
        </Card>
      ) : null}

      <Card>
        <h2 className="text-base font-semibold">3. Limit to an app (optional)</h2>
        <label className="mt-2 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={value.useApp}
            onChange={() => onChange((cur) => ({ ...cur, useApp: !cur.useApp }))}
          />
          Only extract permissions for objects and fields on one app's tabs, plus who can see the app
        </label>
        {value.useApp ? (
          <div className="mt-3 space-y-3">
            <ErrorBanner error={apps.error as Error | null} />
            <label className="block text-sm">
              <span className="mb-1 block font-medium">App</span>
              <select
                aria-label="App"
                className="w-full rounded-md border border-slate-300 px-3 py-2"
                value={appId}
                onChange={(e) => {
                  setAppId(e.target.value);
                  onChange((cur) => ({ ...cur, app: null }));
                }}
              >
                <option value="">{apps.isFetching ? 'Loading apps…' : 'Choose an app'}</option>
                {(apps.data?.apps ?? []).map((a) => (
                  <option key={a.definitionId} value={a.definitionId}>
                    {a.label} ({a.namespacePrefix && a.namespacePrefix !== 'standard' ? `${a.namespacePrefix}__` : ''}
                    {a.developerName}
                    {a.uiType ? `, ${a.uiType === 'Aloha' ? 'Classic' : a.uiType}` : ''})
                  </option>
                ))}
              </select>
            </label>
            <ErrorBanner error={appScope.error as Error | null} />
            {appScope.isFetching ? <p className="text-sm text-slate-500">Resolving app tabs…</p> : null}
            {value.app ? (
              <div className="rounded-md border border-slate-200 p-3 text-sm">
                <p>
                  <strong>{value.app.objectApiNames.length}</strong> object(s) from <strong>{value.app.tabs.length}</strong> tab(s).
                  Visibility: {value.app.visibilityCount ?? 'Not retrieved'} profile/permission set grant(s)
                  {value.app.visibilityError ? <span className="text-amber-700"> ({value.app.visibilityError})</span> : null}
                </p>
                <p className="mt-2 text-slate-700">Objects: {value.app.objectApiNames.join(', ') || 'None'}</p>
                {value.app.unmappedTabs.length ? (
                  <p className="mt-1 text-amber-700">
                    Not tied to an object (Not Applicable): {value.app.unmappedTabs.join(', ')}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </Card>
    </div>
  );
}
