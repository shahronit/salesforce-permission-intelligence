import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { PageHeader, Table } from '../components';

export default function Audit() {
  const q = useQuery({ queryKey: ['audit'], queryFn: () => api<any[]>('/api/audit') });
  return (
    <>
      <PageHeader title="Audit History" subtitle="Local record of extractions, persona changes, connection tests, and file downloads." />
      <Table
        headers={['Time', 'Actor', 'Action', 'Target', 'Detail']}
        rows={(q.data ?? []).map((a) => [a.ts, a.actor, a.action, a.target, a.detail])}
      />
    </>
  );
}
