import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { STAGES } from '@spi/shared';
import { api } from '../api';
import { Button, Card, PageHeader, StatusBadge } from '../components';

export default function RunProgress() {
  const { id } = useParams();
  const q = useQuery({
    queryKey: ['run', id],
    queryFn: () => api<any>(`/api/runs/${id}`),
    refetchInterval: (query) => {
      const status = query.state.data?.run?.status;
      return status && ['Queued', 'Running', 'Cancelling'].includes(status) ? 1500 : false;
    },
  });
  const [events, setEvents] = useState<any[]>([]);
  useEffect(() => {
    if (!id) return;
    const es = new EventSource(`/api/runs/${id}/events`, { withCredentials: true } as EventSourceInit);
    es.onmessage = (ev) => {
      try {
        setEvents((cur) => [...cur.slice(-80), JSON.parse(ev.data)]);
      } catch {
        /* ignore */
      }
    };
    return () => es.close();
  }, [id]);
  const run = q.data?.run;
  if (!run) return <p>Loading run…</p>;
  return (
    <>
      <PageHeader
        title={run.name?.trim() || `Run ${run.id}`}
        subtitle={`${run.environment_alias ? `${run.environment_alias} · ` : ''}${run.environment_label ?? ''} ${run.org_name ?? ''} · started ${run.started_at ?? run.created_at} · ${run.id}`}
        actions={
          <>
            {['Queued', 'Running'].includes(run.status) ? (
              <Button variant="danger" onClick={() => api(`/api/runs/${id}/cancel`, { method: 'POST' })}>
                Cancel
              </Button>
            ) : null}
            <Button variant="secondary" to={`/results/${id}`}>
              Open results
            </Button>
          </>
        }
      />
      <div className="grid gap-3 sm:grid-cols-4">
        <Card>
          Status <div className="mt-1"><StatusBadge value={run.status} /></div>
        </Card>
        <Card>Stage <div className="mt-1 font-medium">{run.stage}</div></Card>
        <Card>Retrieved <div className="mt-1 text-xl font-semibold">{run.retrieved_records}</div></Card>
        <Card>Processed <div className="mt-1 text-xl font-semibold">{run.processed_records}</div></Card>
      </div>
      <ol className="mt-6 space-y-2">
        {STAGES.map((s) => {
          const st = (q.data?.stages ?? []).find((x: any) => x.stage_id === s.id);
          return (
            <li key={s.id} className="flex items-center justify-between rounded-md border border-slate-200 bg-white px-3 py-2 text-sm">
              <span>{s.label}</span>
              <StatusBadge value={st?.status ?? 'Pending'} />
            </li>
          );
        })}
      </ol>
      <Card className="mt-4">
        <h2 className="font-semibold">Live events</h2>
        <ul className="mt-2 max-h-72 space-y-1 overflow-auto font-mono text-xs text-slate-700">
          {events.map((e) => (
            <li key={e.id}>
              [{e.level}] {e.message}
            </li>
          ))}
        </ul>
      </Card>
      <p className="mt-3 text-sm text-slate-600">
        You can navigate away without losing this run. Cancellation takes effect at batch and stage boundaries. A Metadata API call already in flight cannot be interrupted.
      </p>
      <Link className="mt-2 inline-block text-sm text-blue-700" to="/results">
        Back to results
      </Link>
    </>
  );
}
