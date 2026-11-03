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
        <PageHeader title="Results" subtitle="Every pull you have run, ready to open and download." />
        <EmptyState title="No results yet" body="Pull permissions to get Excel and CSV files." />
      </>
    );
  }
  return (
    <>
      <PageHeader title="Results" subtitle="Each pull belongs to one Salesforce org. Open a row to see files and details." />
      <Table
        headers={['Run', 'Environment', 'Organization', 'Started', 'Status', 'Completeness', 'Warnings', 'Errors']}
        rows={q.data.map((r) => [
          <span key={r.id} className="flex flex-col">
            <Link className="font-bold text-indigo-700 hover:text-fuchsia-600 hover:underline" to={`/results/${r.id}`}>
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
