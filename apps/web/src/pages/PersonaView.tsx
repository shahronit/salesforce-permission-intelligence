import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { api } from '../api';
import { Button, Card, PageHeader, StatusBadge, Table } from '../components';

export default function PersonaView() {
  const { id } = useParams();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['persona', id], queryFn: () => api<any>(`/api/personas/${id}/view`) });
  if (!q.data) return <p>Loading…</p>;
  const p = q.data.persona;
  return (
    <>
      <PageHeader title={p.name} subtitle={p.description} />
      <Card className="mb-4 text-sm">
        <p>Role: {p.business_role || '—'}</p>
        <p>Criteria: {p.mapping_criteria}</p>
        <p>
          Status: <StatusBadge value={p.mapping_status} /> · Source: {p.mapping_source}
        </p>
      </Card>
      <h2 className="mb-2 font-semibold">Mappings</h2>
      <Table
        headers={['Type', 'Name', 'Status', 'Evidence', 'Actions']}
        rows={(q.data.mappings ?? []).map((m: any) => [
          m.subject_type,
          m.subject_name,
          <StatusBadge value={m.status} />,
          m.evidence_json,
          <span className="flex gap-2">
            <Button
              variant="secondary"
              onClick={async () => {
                await api(`/api/persona-mappings/${m.id}/approve`, { method: 'POST' });
                void qc.invalidateQueries({ queryKey: ['persona', id] });
              }}
            >
              Approve
            </Button>
            <Button
              variant="ghost"
              onClick={async () => {
                await api(`/api/persona-mappings/${m.id}/reject`, { method: 'POST' });
                void qc.invalidateQueries({ queryKey: ['persona', id] });
              }}
            >
              Reject
            </Button>
          </span>,
        ])}
      />
      <h2 className="mb-2 mt-6 font-semibold">Effective access (latest run)</h2>
      <Table
        headers={['User', 'Resource', 'Dimension', 'Result', 'Source', 'Status', 'Limitations', 'Variance']}
        rows={(q.data.effective ?? []).map((e: any) => [
          e.representative_username,
          e.resource,
          e.dimension,
          e.assessed_result,
          e.granting_source,
          <StatusBadge value={e.verification_status} />,
          e.limitations,
          e.variance_note,
        ])}
      />
    </>
  );
}
