import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DEFAULT_CATEGORY_IDS } from '@spi/shared';
import { api } from '../api';
import { Button, Card, PageHeader, StatusBadge, Table } from '../components';

export default function Schedules() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['schedules'], queryFn: () => api<any[]>('/api/schedules') });
  const envs = useQuery({ queryKey: ['envs'], queryFn: () => api<any[]>('/api/environments') });
  const [name, setName] = useState('Weekly audit');
  const [cron, setCron] = useState('0 7 * * 1');
  const [tz, setTz] = useState('UTC');
  const [envId, setEnvId] = useState('');
  const create = useMutation({
    mutationFn: () =>
      api('/api/schedules', {
        method: 'POST',
        body: JSON.stringify({
          name,
          cron,
          timezone: tz,
          enabled: true,
          config: {
            environmentIds: [envId],
            personaMode: 'both',
            categories: DEFAULT_CATEGORY_IDS,
            outputFormat: 'both',
          },
        }),
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['schedules'] }),
  });
  return (
    <>
      <PageHeader
        title="Scheduled Runs"
        subtitle="Schedules run only while this local application is running. Missed windows are not backfilled automatically."
      />
      <Card className="mb-4 grid gap-3 md:grid-cols-4">
        <input className="rounded-md border border-slate-300 px-3 py-2 text-sm" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="rounded-md border border-slate-300 px-3 py-2 text-sm" value={cron} onChange={(e) => setCron(e.target.value)} />
        <input className="rounded-md border border-slate-300 px-3 py-2 text-sm" value={tz} onChange={(e) => setTz(e.target.value)} />
        <select className="rounded-md border border-slate-300 px-3 py-2 text-sm" value={envId} onChange={(e) => setEnvId(e.target.value)}>
          <option value="">Environment…</option>
          {(envs.data ?? []).map((e) => (
            <option key={e.id} value={e.id}>
              {e.alias}
            </option>
          ))}
        </select>
        <Button disabled={!envId} onClick={() => create.mutate()}>
          Create schedule
        </Button>
      </Card>
      <Table
        headers={['Name', 'Cron', 'Timezone', 'Enabled', 'Last', 'Next', 'Actions']}
        rows={(q.data ?? []).map((s) => [
          s.name,
          s.cron,
          s.timezone,
          <StatusBadge value={s.enabled ? 'Enabled' : 'Disabled'} />,
          s.last_run_at,
          s.next_run_at,
          <Button
            variant="danger"
            onClick={async () => {
              await api(`/api/schedules/${s.id}`, { method: 'DELETE' });
              void qc.invalidateQueries({ queryKey: ['schedules'] });
            }}
          >
            Delete
          </Button>,
        ])}
      />
    </>
  );
}
