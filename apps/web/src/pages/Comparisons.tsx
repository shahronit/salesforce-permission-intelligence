import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { Button, Card, PageHeader, StatusBadge, Table } from '../components';

export default function Comparisons() {
  const qc = useQueryClient();
  const runs = useQuery({ queryKey: ['runs'], queryFn: () => api<any[]>('/api/runs') });
  const list = useQuery({ queryKey: ['cmps'], queryFn: () => api<any[]>('/api/comparisons') });
  const [prod, setProd] = useState('');
  const [sand, setSand] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const detail = useQuery({
    queryKey: ['cmp', selected],
    queryFn: () => api<any>(`/api/comparisons/${selected}`),
    enabled: Boolean(selected),
  });
  const create = useMutation({
    mutationFn: () => api<{ id: string }>('/api/comparisons', { method: 'POST', body: JSON.stringify({ productionRunId: prod, sandboxRunId: sand }) }),
    onSuccess: (r) => {
      setSelected(r.id);
      void qc.invalidateQueries({ queryKey: ['cmps'] });
    },
  });
  return (
    <>
      <PageHeader
        title="Environment Comparisons"
        subtitle="Matches metadata by API names. Record IDs are never treated as stable across organizations. This view is read-only and never synchronizes permissions."
      />
      <Card className="mb-4 grid gap-3 md:grid-cols-3">
        <label className="text-sm">
          Production run
          <select className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2" value={prod} onChange={(e) => setProd(e.target.value)}>
            <option value="">Select…</option>
            {(runs.data ?? []).map((r) => (
              <option key={r.id} value={r.id}>
                {r.environment_label} {r.org_name} {r.id}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Sandbox run
          <select className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2" value={sand} onChange={(e) => setSand(e.target.value)}>
            <option value="">Select…</option>
            {(runs.data ?? []).map((r) => (
              <option key={r.id} value={r.id}>
                {r.environment_label} {r.org_name} {r.id}
              </option>
            ))}
          </select>
        </label>
        <div className="flex items-end">
          <Button disabled={!prod || !sand} onClick={() => create.mutate()}>
            Compare
          </Button>
        </div>
      </Card>
      <Table
        headers={['Comparison', 'Production', 'Sandbox', 'Created', 'Open']}
        rows={(list.data ?? []).map((c) => [
          c.id,
          c.production_run_id,
          c.sandbox_run_id,
          c.created_at,
          <Button variant="secondary" onClick={() => setSelected(c.id)}>
            View
          </Button>,
        ])}
      />
      {detail.data ? (
        <div className="mt-4">
          <Table
            headers={['Category', 'API name', 'Production', 'Sandbox', 'Difference', 'Explanation']}
            rows={(detail.data.rows ?? []).map((r: any) => [
              r.category,
              r.resource_api_name,
              r.production_value,
              r.sandbox_value,
              <StatusBadge value={r.difference_status} />,
              r.explanation,
            ])}
          />
        </div>
      ) : null}
    </>
  );
}
