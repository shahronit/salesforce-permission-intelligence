import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { PageHeader, Table } from '../components';

export default function Dictionary() {
  const q = useQuery({ queryKey: ['dict'], queryFn: () => api<{ columns: any[] }>('/api/dictionary') });
  return (
    <>
      <PageHeader title="Column guide" subtitle="What each column means in the Excel, CSV, and this app." />
      <Table
        headers={['Sheet', 'Column', 'Type', 'Description']}
        rows={(q.data?.columns ?? []).map((c) => [c.sheet, c.name, c.type, c.description])}
      />
    </>
  );
}
