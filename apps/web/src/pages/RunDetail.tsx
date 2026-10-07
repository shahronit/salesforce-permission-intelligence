import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { RESULT_TABS, columnLabel } from '@spi/shared';
import { api } from '../api';
import { Button, Card, PageHeader, StatusBadge, Table } from '../components';
import { DownloadLink, RunFiles } from './RunFiles';

export default function RunDetail() {
  const { id } = useParams();
  const [tab, setTab] = useState('overview');
  const q = useQuery({ queryKey: ['run', id], queryFn: () => api<any>(`/api/runs/${id}`) });
  const data = useQuery({
    queryKey: ['run-data', id, tab],
    queryFn: () => api<any>(`/api/runs/${id}/data/${tab}`),
    enabled: !['overview', 'personas', 'files'].includes(tab),
  });
  const run = q.data?.run;
  if (!run) return <p>Loading…</p>;
  return (
    <>
      <PageHeader
        title={`Results ${run.id}`}
        subtitle={`${run.environment_label} · ${run.org_name} · ${run.status}`}
        actions={<Button variant="secondary" to={`/runs/${id}`}>Progress</Button>}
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
      {tab === 'files' && <RunFiles files={q.data.files} />}
      {tab === 'quality' && (
        <Table
          headers={['Severity', 'Category', 'Code', 'Message']}
          rows={(q.data.exceptions ?? []).map((e: any) => [e.severity, e.category, e.code, e.message])}
        />
      )}
      {!['overview', 'files', 'quality', 'personas'].includes(tab) && data.data && (
        <div className="space-y-2">
          <div className="flex items-center justify-between text-sm text-slate-600">
            <span>
              Showing {data.data.rows?.length ?? 0} of {(data.data.total ?? 0).toLocaleString()} rows
            </span>
            {data.data.total ? (
              <DownloadLink href={`/api/runs/${id}/data/${tab}/csv`}>Download all rows (CSV)</DownloadLink>
            ) : null}
          </div>
          <Table
            headers={Object.keys(data.data.rows[0] ?? { info: '' }).map(columnLabel)}
            rows={(data.data.rows ?? []).map((r: any) => Object.values(r).map((v) => String(v ?? '')))}
          />
        </div>
      )}
      {tab === 'personas' && <p className="text-sm text-slate-600">Open Persona Management to review Proposed mappings from this run. They are not auto-approved.</p>}
    </>
  );
}
