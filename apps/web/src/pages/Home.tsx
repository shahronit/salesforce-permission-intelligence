import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Download, FolderOpen, Plug, Sparkles, Table2 } from 'lucide-react';
import { api } from '../api';
import { Button, Card, EmptyState, IconBadge, Metric, PageHeader, StatusBadge } from '../components';

const TILES = [
  {
    to: '/environments',
    title: '1. Connect Salesforce',
    body: 'Sign in to an org. This app only reads.',
    tone: 'indigo' as const,
    icon: <Plug className="h-5 w-5" />,
  },
  {
    to: '/extract',
    title: '2. Pull permissions',
    body: 'Pick who and what to include, then pull a snapshot.',
    tone: 'magenta' as const,
    icon: <Download className="h-5 w-5" />,
  },
  {
    to: '/validate',
    title: '3. Check a spreadsheet',
    body: 'Upload what you expect. We mark Match, Unmatch, and Missing.',
    tone: 'sky' as const,
    icon: <Table2 className="h-5 w-5" />,
  },
  {
    to: '/matrix',
    title: '4. Update your matrix',
    body: 'Fill unmatched cells in the same Excel or CSV. Changes are sky blue.',
    tone: 'lime' as const,
    icon: <Sparkles className="h-5 w-5" />,
  },
];

export default function Home() {
  const q = useQuery({ queryKey: ['dashboard'], queryFn: () => api<any>('/api/dashboard') });
  const d = q.data;
  if (!d) return <p className="font-bold text-indigo-800">Loading your start page…</p>;
  return (
    <>
      <PageHeader
        title="Home"
        subtitle="Start here. Connect an org, pull permissions, then check or update your sheet."
        icon={
          <IconBadge tone="magenta">
            <Sparkles className="h-5 w-5" />
          </IconBadge>
        }
        actions={
          d.lastRun ? (
            <Button to="/extract">Pull permissions</Button>
          ) : (
            <Button to="/environments">Connect Salesforce</Button>
          )
        }
      />
      <div className="grid gap-3 md:grid-cols-2">
        {TILES.map((tile) => (
          <Link key={tile.to} to={tile.to} className="spi-pop block">
            <Card className="h-full">
              <div className="flex items-start gap-3">
                <IconBadge tone={tile.tone}>{tile.icon}</IconBadge>
                <div>
                  <h2 className="font-extrabold text-indigo-950">{tile.title}</h2>
                  <p className="mt-1 text-sm font-medium text-indigo-800/70">{tile.body}</p>
                </div>
              </div>
            </Card>
          </Link>
        ))}
      </div>
      {!d.lastRun ? (
        <div className="mt-4">
          <EmptyState
            title="Nothing pulled yet"
            body="Connect a Salesforce org, then pull permissions. Numbers show up from real runs only."
            action={<Button to="/extract">Pull permissions</Button>}
            icon={<Download className="h-8 w-8" />}
          />
        </div>
      ) : (
        <>
          <div className="mt-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Metric label="Permission sets" value={d.stats?.permissionSets} />
            <Metric label="Permission set groups" value={d.stats?.groups} />
            <Metric label="Users analyzed" value={d.stats?.users} />
            <Metric label="Job roles" value={d.personas} />
            <Metric label="Objects" value={d.stats?.objects} />
            <Metric label="Field permissions" value={d.stats?.fields} />
            <Metric label="Record types" value={d.stats?.recordTypes} />
            <Metric
              label="Completeness"
              value={d.lastRun.completeness_pct != null ? `${d.lastRun.completeness_pct}%` : d.lastRun.completeness}
            />
          </div>
          <div className="mt-6 grid gap-4 lg:grid-cols-2">
            <Card>
              <h2 className="font-extrabold">Connected orgs</h2>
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
              <h2 className="font-extrabold">Jump in</h2>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button to="/extract">Pull permissions</Button>
                <Button variant="secondary" to={`/results/${d.lastRun.id}`}>
                  Open latest results
                </Button>
                <Button variant="secondary" to="/comparisons">
                  Compare two orgs
                </Button>
                <Button variant="secondary" to="/personas">
                  Review job roles
                </Button>
              </div>
            </Card>
          </div>
          <Card className="mt-4">
            <h2 className="flex items-center gap-2 font-extrabold">
              <FolderOpen className="h-4 w-4 text-indigo-500" />
              Recent runs
            </h2>
            <ul className="mt-3 space-y-2 text-sm">
              {d.recent.map((r: any) => (
                <li key={r.id} className="flex items-center justify-between">
                  <Link className="font-bold text-indigo-700 hover:text-fuchsia-600 hover:underline" to={`/results/${r.id}`}>
                    {r.name?.trim() || r.id}
                  </Link>
                  <StatusBadge value={r.status} />
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}
      {(d.environments ?? []).length > 0 && !d.lastRun ? (
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          {(d.environments ?? []).map((e: any) => (
            <Card key={e.id}>
              <div className="flex items-center justify-between">
                <div className="font-extrabold">{e.alias}</div>
                <StatusBadge value={e.status} />
              </div>
              <p className="mt-2 text-sm text-indigo-800/70">{e.org_name ?? 'Org not checked yet'}</p>
            </Card>
          ))}
        </div>
      ) : null}
      {d.warnings?.length ? (
        <Card className="mt-4">
          <h2 className="font-extrabold">Latest warnings</h2>
          <ul className="mt-3 space-y-1 text-sm text-indigo-800">
            {d.warnings.map((w: any) => (
              <li key={w.id}>{w.message}</li>
            ))}
          </ul>
        </Card>
      ) : null}
    </>
  );
}
