import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { RESULT_TABS, columnLabel } from '@spi/shared';
import { api } from '../api';
import { Button, Card, ErrorBanner, PageHeader, StatusBadge, Table } from '../components';
import { DownloadLink, RunFiles } from './RunFiles';

const PROFILE_VIEWS = [
  { id: 'profileObject', label: 'Object permissions' },
  { id: 'profileFls', label: 'Field-level security' },
  { id: 'profileSystem', label: 'System permissions' },
  { id: 'profileTabs', label: 'Tab settings' },
  { id: 'profileSetup', label: 'Apex, Visualforce, and app access' },
];

const NON_DATA_TABS = ['overview', 'personas', 'files', 'quality'];

export function runTitle(run: { name?: string | null; id: string }) {
  return run.name?.trim() || run.id;
}

function RunName({ run }: { run: { id: string; name: string | null } }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(run.name ?? '');
  const save = useMutation({
    mutationFn: () => api(`/api/runs/${run.id}`, { method: 'PATCH', body: JSON.stringify({ name: value }) }),
    onSuccess: () => {
      setEditing(false);
      void qc.invalidateQueries({ queryKey: ['run', run.id] });
      void qc.invalidateQueries({ queryKey: ['runs'] });
    },
  });
  if (!editing) {
    return (
      <Button variant="secondary" onClick={() => setEditing(true)}>
        Rename
      </Button>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        aria-label="Run name"
        className="w-72 rounded-md border border-slate-300 px-2 py-2 text-sm"
        value={value}
        maxLength={120}
        onChange={(e) => setValue(e.target.value)}
      />
      <Button disabled={!value.trim() || save.isPending} onClick={() => save.mutate()}>
        Save
      </Button>
      <Button variant="ghost" onClick={() => setEditing(false)}>
        Cancel
      </Button>
      <ErrorBanner error={save.error as Error | null} />
    </div>
  );
}

function ColumnChooser({ columns, href }: { columns: string[]; href: string }) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>(columns);
  if (!open) {
    return (
      <Button variant="secondary" onClick={() => setOpen(true)}>
        Choose columns…
      </Button>
    );
  }
  return (
    <Card className="w-full">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="font-medium">Columns for the CSV download</span>
        <span className="flex gap-3">
          <button type="button" className="text-blue-700 underline" onClick={() => setPicked(columns)}>
            All
          </button>
          <button type="button" className="text-blue-700 underline" onClick={() => setPicked([])}>
            None
          </button>
          <button type="button" className="text-blue-700 underline" onClick={() => setOpen(false)}>
            Close
          </button>
        </span>
      </div>
      <div className="grid gap-1 sm:grid-cols-2 lg:grid-cols-4">
        {columns.map((c) => (
          <label key={c} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={picked.includes(c)}
              onChange={() => setPicked((cur) => (cur.includes(c) ? cur.filter((x) => x !== c) : columns.filter((x) => x === c || cur.includes(x))))}
            />
            {columnLabel(c)}
          </label>
        ))}
      </div>
      <div className="mt-3">
        {picked.length ? (
          <DownloadLink primary href={`${href}?columns=${picked.join(',')}`}>
            Download {picked.length} column(s) as CSV
          </DownloadLink>
        ) : (
          <span className="text-sm text-amber-700">Select at least one column.</span>
        )}
      </div>
    </Card>
  );
}

export default function RunDetail() {
  const { id } = useParams();
  const [tab, setTab] = useState('overview');
  const [profileView, setProfileView] = useState(PROFILE_VIEWS[0].id);
  const dataTab = tab === 'profiles' ? profileView : tab;
  const q = useQuery({ queryKey: ['run', id], queryFn: () => api<any>(`/api/runs/${id}`) });
  const data = useQuery({
    queryKey: ['run-data', id, dataTab],
    queryFn: () => api<any>(`/api/runs/${id}/data/${dataTab}`),
    enabled: !NON_DATA_TABS.includes(tab),
  });
  const run = q.data?.run;
  if (!run) return <p>Loading…</p>;
  const columns: string[] = Object.keys(data.data?.rows?.[0] ?? {});
  return (
    <>
      <PageHeader
        title={runTitle(run)}
        subtitle={`${run.environment_alias ? `${run.environment_alias} · ` : ''}${run.environment_label ?? ''} · ${run.org_name ?? ''} · ${run.status} · ${run.id}`}
        actions={
          <>
            <RunName key={run.name ?? ''} run={run} />
            <Button variant="secondary" to={`/runs/${id}`}>
              Progress
            </Button>
          </>
        }
      />
      <div className="mb-4 flex flex-wrap gap-1">
        {RESULT_TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`rounded-md px-3 py-1.5 text-sm ${tab === t.id ? 'bg-blue-700 text-white' : 'bg-white text-slate-700 ring-1 ring-slate-200'}`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'overview' && (
        <div className="space-y-4">
          {q.data.scope ? (
            <Card className="border-amber-200 bg-amber-50 text-sm">
              <p className="font-semibold text-amber-900">{q.data.scope.label}</p>
              <ul className="ml-5 mt-2 list-disc text-amber-900">
                {q.data.scope.users?.length ? <li>Users: {q.data.scope.users.map((u: any) => `${u.name} (${u.username})`).join(', ')}</li> : null}
                <li>
                  Permission sets:{' '}
                  {q.data.scope.psIds ? q.data.scope.permissionSets.map((p: any) => p.name).join(', ') || 'none matched' : 'all'}
                </li>
                <li>
                  App:{' '}
                  {q.data.scope.app
                    ? `${q.data.scope.app.label} - objects: ${(q.data.scope.objects ?? []).join(', ') || 'none'}`
                    : 'none (all objects)'}
                </li>
                {q.data.scope.unmappedTabs?.length ? <li>Tabs not tied to an object: {q.data.scope.unmappedTabs.join(', ')}</li> : null}
                {(q.data.scope.notes ?? []).map((n: string) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </Card>
          ) : null}
          <Card>
            <div className="grid gap-2 text-sm sm:grid-cols-2">
              <div>Status: <StatusBadge value={run.status} /></div>
              <div>Completeness: {run.completeness} ({run.completeness_pct ?? '—'}%)</div>
              <div>Retrieved: {run.retrieved_records}</div>
              <div>Exported: {run.exported_records}</div>
            </div>
          </Card>
          <Table
            headers={['Category', 'Source', 'Retrieved', 'Exported', 'Status', 'Completeness']}
            rows={(q.data.coverage ?? []).map((c: any) => [c.category, c.retrieval_source, c.retrieved_count, c.exported_count, c.status, c.completeness])}
          />
        </div>
      )}
      {tab === 'files' && <RunFiles runId={run.id} files={q.data.files} />}
      {tab === 'quality' && (
        <Table
          headers={['Severity', 'Category', 'Code', 'Message']}
          rows={(q.data.exceptions ?? []).map((e: any) => [e.severity, e.category, e.code, e.message])}
        />
      )}
      {tab === 'profiles' && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-slate-600">Permissions granted directly on each profile:</span>
          {PROFILE_VIEWS.map((v) => (
            <button
              key={v.id}
              onClick={() => setProfileView(v.id)}
              className={`rounded-full px-3 py-1 ${profileView === v.id ? 'bg-slate-800 text-white' : 'bg-white text-slate-700 ring-1 ring-slate-200'}`}
            >
              {v.label}
            </button>
          ))}
        </div>
      )}
      {!NON_DATA_TABS.includes(tab) && data.data && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-600">
            <span>
              Showing {data.data.rows?.length ?? 0} of {(data.data.total ?? 0).toLocaleString()} rows
            </span>
            {data.data.total ? (
              <div className="flex flex-wrap gap-2">
                <DownloadLink href={`/api/runs/${id}/data/${dataTab}/csv`}>Download all rows (CSV)</DownloadLink>
              </div>
            ) : null}
          </div>
          {data.data.total ? <ColumnChooser key={dataTab} columns={columns} href={`/api/runs/${id}/data/${dataTab}/csv`} /> : null}
          <Table
            headers={(columns.length ? columns : ['info']).map(columnLabel)}
            rows={(data.data.rows ?? []).map((r: any) => Object.values(r).map((v) => String(v ?? '')))}
          />
          {tab === 'profiles' && !data.data.total ? (
            <p className="text-sm text-slate-600">
              No profile-level rows for this view. Select Profiles plus the matching category (for example Object Permissions) when you start an extraction.
            </p>
          ) : null}
        </div>
      )}
      {tab === 'personas' && <p className="text-sm text-slate-600">Open Persona Management to review Proposed mappings from this run. They are not auto-approved.</p>}
    </>
  );
}
