import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { Button, Card, PageHeader, StatusBadge, Table } from '../components';

export default function Personas() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['personas'], queryFn: () => api<any>('/api/personas') });
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: () => api('/api/personas', { method: 'POST', body: JSON.stringify({ name, description: '', businessRole: '', mappingCriteria: '' }) }),
    onSuccess: () => {
      setName('');
      void qc.invalidateQueries({ queryKey: ['personas'] });
    },
  });
  return (
    <>
      <PageHeader
        title="Persona Management"
        subtitle="Business personas are stored locally. Approving a mapping does not change Salesforce assignments."
      />
      <Card className="mb-4 flex flex-wrap items-end gap-2">
        <div>
          <label className="text-sm">New persona</label>
          <input className="mt-1 block rounded-md border border-slate-300 px-3 py-2" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <Button disabled={!name} onClick={() => create.mutate()}>
          Create
        </Button>
        <a className="text-sm text-blue-700 underline" href="/api/personas/export">
          Export JSON
        </a>
      </Card>
      <Table
        headers={['Name', 'Role', 'Status', 'Source', 'Open']}
        rows={(q.data?.personas ?? []).map((p: any) => [
          p.name,
          p.business_role,
          <StatusBadge value={p.mapping_status} />,
          p.mapping_source,
          <Link className="text-blue-700 underline" to={`/personas/${p.id}`}>
            View
          </Link>,
        ])}
      />
    </>
  );
}
