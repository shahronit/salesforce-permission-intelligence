import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { Button, Card, EmptyState, Metric, PageHeader, StatusBadge } from '../components';

export default function Home() {
  const q = useQuery({ queryKey: ['dashboard'], queryFn: () => api<any>('/api/dashboard') });
  const d = q.data;
  if (!d) return <p>Loading dashboard…</p>;
  if (!d.lastRun) {
    return (
      <>
        <PageHeader title="Home" subtitle="Operational overview of connected Salesforce organizations and audit runs." />
        <EmptyState
          title="No extraction has been run"
          body="Connect a Salesforce organization, then start a read-only extraction. Metrics appear from actual run data only."
          action={<Button to="/extract">Start New Extraction</Button>}
        />
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          {(d.environments ?? []).map((e: any) => (
            <Card key={e.id}>
              <div className="flex items-center justify-between">
                <div className="font-medium">{e.alias}</div>
                <StatusBadge value={e.status} />
              </div>
              <p className="mt-2 text-sm text-slate-600">{e.org_name ?? 'Organization not verified yet'}</p>
            </Card>
          ))}
        </div>
      </>
    );
  }
  return (
    <>
      <PageHeader
        title="Home"
        subtitle="Live metrics from the latest verified extraction. Empty values mean the category was not retrieved."
        actions={<Button to="/extract">Start New Extraction</Button>}
      />
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Metric label="Permission sets" value={d.stats?.permissionSets} />
        <Metric label="Permission set groups" value={d.stats?.groups} />
        <Metric label="Users analyzed" value={d.stats?.users} />
        <Metric label="Personas" value={d.personas} />
        <Metric label="Objects" value={d.stats?.objects} />
        <Metric label="Field permissions" value={d.stats?.fields} />
        <Metric label="Record types" value={d.stats?.recordTypes} />
        <Metric label="Completeness" value={d.lastRun.completeness_pct != null ? `${d.lastRun.completeness_pct}%` : d.lastRun.completeness} />
      </div>
      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <Card>
          <h2 className="font-semibold">Connected organizations</h2>
          <ul className="mt-3 space-y-2 text-sm">
            {d.environments.map((e: any) => (
              <li key={e.id} className="flex items-center justify-between">
                <span>
                  {e.label}: {e.org_name ?? e.alias}
                </span>
                <StatusBadge value={e.status} />
              </li>
            ))}
          </ul>
        </Card>
        <Card>
          <h2 className="font-semibold">Quick actions</h2>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button to="/extract">Start New Extraction</Button>
            <Button variant="secondary" to={`/results/${d.lastRun.id}`}>
              View Latest Results
            </Button>
            <Button variant="secondary" to="/comparisons">
              Compare Environments
            </Button>
            <Button variant="secondary" to="/personas">
              Manage Personas
            </Button>
            <Button variant="secondary" to="/environments">
              Configure Connections
            </Button>
          </div>
        </Card>
      </div>
      <Card className="mt-4">
        <h2 className="font-semibold">Recent runs</h2>
        <ul className="mt-3 space-y-2 text-sm">
          {d.recent.map((r: any) => (
            <li key={r.id} className="flex items-center justify-between">
              <Link className="text-blue-700 hover:underline" to={`/results/${r.id}`}>
                {r.name?.trim() || r.id}
              </Link>
              <StatusBadge value={r.status} />
            </li>
          ))}
        </ul>
      </Card>
      {d.warnings?.length ? (
        <Card className="mt-4">
          <h2 className="font-semibold">Latest audit warnings</h2>
          <ul className="mt-3 space-y-1 text-sm text-slate-700">
            {d.warnings.map((w: any) => (
              <li key={w.id}>{w.message}</li>
            ))}
          </ul>
        </Card>
      ) : null}
    </>
  );
}
