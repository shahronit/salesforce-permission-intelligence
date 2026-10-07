import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { PageHeader, Table } from '../components';

export default function Dictionary() {
  const q = useQuery({ queryKey: ['dict'], queryFn: () => api<{ columns: any[] }>('/api/dictionary') });
  return (
    <>
      <PageHeader title="Data Dictionary" subtitle="Column definitions shared by the workbook, CSV exports, and this application." />
      <Table
        headers={['Sheet', 'Column', 'Type', 'Description']}
        rows={(q.data?.columns ?? []).map((c) => [c.sheet, c.name, c.type, c.description])}
      />
    </>
  );
}
