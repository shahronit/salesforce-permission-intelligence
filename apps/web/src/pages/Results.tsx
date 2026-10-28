import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { EmptyState, PageHeader, StatusBadge, Table } from '../components';
import { runTitle } from './RunDetail';

export default function Results() {
  const q = useQuery({ queryKey: ['runs'], queryFn: () => api<any[]>('/api/runs') });
  if (!q.data?.length) {
    return (
      <>
        <PageHeader title="Results" subtitle="Searchable extraction history." />
        <EmptyState title="No results yet" body="Run an extraction to generate workbooks and CSV exports." />
      </>
    );
  }
  return (
    <>
      <PageHeader title="Results" subtitle="Each run is isolated by verified organization ID." />
      <Table
        headers={['Run', 'Environment', 'Organization', 'Started', 'Status', 'Completeness', 'Warnings', 'Errors']}
        rows={q.data.map((r) => [
          <span key={r.id} className="flex flex-col">
            <Link className="text-blue-700 hover:underline" to={`/results/${r.id}`}>
              {runTitle(r)}
            </Link>
            <span className="font-mono text-xs text-slate-500">{r.id}</span>
          </span>,
          [r.environment_alias, r.environment_label].filter(Boolean).join(' · '),
          r.org_name,
          r.started_at ?? r.created_at,
          <StatusBadge value={r.status} />,
          r.completeness,
          r.warning_count,
          r.error_count,
        ])}
      />
    </>
  );
}
