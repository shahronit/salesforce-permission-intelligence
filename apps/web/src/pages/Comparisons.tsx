import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { Button, Card, ErrorBanner, PageHeader, StatusBadge, Table } from '../components';
import { DownloadLink } from './RunFiles';

const MAX_ROWS = 500;

type RunRow = {
  id: string;
  name: string | null;
  status: string;
  environment_alias: string | null;
  environment_label: string | null;
  org_name: string | null;
  org_id: string | null;
  started_at: string | null;
  created_at: string;
};

type Summary = { category: string; label: string; status: string; n: number };

function runOption(r: RunRow) {
  const when = new Date(r.started_at ?? r.created_at).toLocaleString();
  return `${r.name?.trim() || r.id} — ${r.environment_alias ?? '?'} (${r.environment_label ?? 'Unknown'}) — ${when}`;
}

function OrgCard({ label, run }: { label: string; run: RunRow | null }) {
  return (
    <div className="rounded-md border border-slate-200 p-3 text-sm">
      <div className="font-semibold">{label}</div>
      {run ? (
        <ul className="mt-1 text-slate-600">
          <li>Run: {run.name?.trim() || run.id}</li>
          <li>
            Org: {run.org_name ?? '—'} ({run.org_id ?? 'not verified'})
          </li>
          <li>
            Connection: {run.environment_alias ?? '—'} · verified as {run.environment_label ?? 'Unknown'}
          </li>
        </ul>
      ) : (
        <p className="text-slate-500">Run no longer available.</p>
      )}
    </div>
  );
}

function ComparisonDetail({ id }: { id: string }) {
  const detail = useQuery({ queryKey: ['cmp', id], queryFn: () => api<any>(`/api/comparisons/${id}`) });
  const [category, setCategory] = useState('');
  const [result, setResult] = useState('');
  const [search, setSearch] = useState('');
  const c = detail.data?.comparison;
  const left = c?.left_label ?? 'Production';
  const right = c?.right_label ?? 'Sandbox';
  const summary: Summary[] = detail.data?.summary ?? [];
  const labels = useMemo(() => Object.fromEntries(summary.map((s) => [s.category, s.label])), [summary]);
  const statuses = [`Missing in ${right}`, `Missing in ${left}`, 'Different', 'Not compared'];
  const byCategory = useMemo(() => {
    const m = new Map<string, Record<string, number>>();
    for (const s of summary) m.set(s.category, { ...(m.get(s.category) ?? {}), [s.status]: s.n });
    return m;
  }, [summary]);
  const rows: any[] = detail.data?.rows ?? [];
  const filtered = rows.filter(
    (r) =>
      (!category || r.category === category) &&
      (!result || r.difference_status === result) &&
      (!search || String(r.resource_api_name).toLowerCase().includes(search.toLowerCase())),
  );
  if (detail.isLoading) return <p className="mt-4 text-sm text-slate-500">Loading comparison…</p>;
  if (!c) return <ErrorBanner error={detail.error as Error | null} />;
  const totals = statuses.map((s) => summary.filter((x) => x.status === s).reduce((n, x) => n + x.n, 0));
  return (
    <div className="mt-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{c.name ?? `${left} vs ${right}`}</h2>
          <p className="text-sm text-slate-600">Matched by API name. Record IDs are never compared across orgs.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <DownloadLink primary href={`/api/comparisons/${id}/export?format=xlsx`}>
            Download Excel
          </DownloadLink>
          <DownloadLink href={`/api/comparisons/${id}/export?format=csv`}>Download CSV</DownloadLink>
        </div>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <OrgCard label={`Baseline: ${left}`} run={detail.data.runs.left} />
        <OrgCard label={`Compared: ${right}`} run={detail.data.runs.right} />
      </div>
      <div className="grid gap-3 sm:grid-cols-4">
        {statuses.map((s, i) => (
          <button
            key={s}
            type="button"
            onClick={() => setResult((cur) => (cur === s ? '' : s))}
            className={`rounded-lg border p-3 text-left ${result === s ? 'border-blue-700 bg-blue-50' : 'border-slate-200 bg-white'}`}
          >
            <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{s}</div>
            <div className="mt-1 text-2xl font-semibold">{totals[i].toLocaleString()}</div>
          </button>
        ))}
      </div>
      <Table
        headers={['Category', ...statuses]}
        rows={[...byCategory.entries()].map(([cat, counts]) => [
          <button type="button" className="text-left text-blue-700 underline" onClick={() => setCategory(cat)}>
            {labels[cat] ?? cat}
          </button>,
          ...statuses.map((s) => (counts[s] ? counts[s].toLocaleString() : '—')),
        ])}
      />
      <Card className="grid gap-3 md:grid-cols-3">
        <label className="text-sm">
          Category
          <select className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2" value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">All categories</option>
            {[...byCategory.keys()].map((k) => (
              <option key={k} value={k}>
                {labels[k] ?? k}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Result
          <select className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2" value={result} onChange={(e) => setResult(e.target.value)}>
            <option value="">All results</option>
            {[...statuses, 'Scope mismatch', 'Same organization'].map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Search item
          <input
            className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2"
            value={search}
            placeholder="Profile, permission set, object, field…"
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
      </Card>
      <p className="text-sm text-slate-600">
        Showing {Math.min(filtered.length, MAX_ROWS).toLocaleString()} of {filtered.length.toLocaleString()} matching rows
        {filtered.length > MAX_ROWS ? '. Download Excel or CSV for the full list.' : '.'}
      </p>
      <Table
        headers={['Category', 'Item', `${left}`, `${right}`, 'Result', 'Explanation']}
        rows={filtered.slice(0, MAX_ROWS).map((r) => [
          labels[r.category] ?? r.category,
          <span className="break-all">{r.resource_api_name}</span>,
          r.production_value ?? '—',
          r.sandbox_value ?? '—',
          <StatusBadge value={r.difference_status} />,
          r.explanation,
        ])}
      />
    </div>
  );
}

export default function Comparisons() {
  const qc = useQueryClient();
  const runs = useQuery({ queryKey: ['runs'], queryFn: () => api<RunRow[]>('/api/runs') });
  const list = useQuery({ queryKey: ['cmps'], queryFn: () => api<any[]>('/api/comparisons') });
  const completed = (runs.data ?? []).filter((r) => r.status.startsWith('Completed'));
  const [leftRun, setLeftRun] = useState('');
  const [rightRun, setRightRun] = useState('');
  const [leftLabel, setLeftLabel] = useState('');
  const [rightLabel, setRightLabel] = useState('');
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const runById = (id: string) => completed.find((r) => r.id === id);
  const pick = (id: string, side: 'left' | 'right') => {
    const alias = runById(id)?.environment_alias ?? '';
    if (side === 'left') {
      setLeftRun(id);
      setLeftLabel(alias);
    } else {
      setRightRun(id);
      setRightLabel(alias);
    }
  };
  const sameOrg = leftRun && rightRun && runById(leftRun)?.org_id && runById(leftRun)?.org_id === runById(rightRun)?.org_id;
  const create = useMutation({
    mutationFn: () =>
      api<{ id: string }>('/api/comparisons', {
        method: 'POST',
        body: JSON.stringify({
          productionRunId: leftRun,
          sandboxRunId: rightRun,
          leftLabel: leftLabel || undefined,
          rightLabel: rightLabel || undefined,
          name: name || undefined,
        }),
      }),
    onSuccess: (r) => {
      setSelected(r.id);
      void qc.invalidateQueries({ queryKey: ['cmps'] });
    },
  });
  return (
    <>
      <PageHeader
        title="Org Audit and Comparison"
        subtitle="Compare two orgs, such as Prod and UAT or UAT and Dev, to see which permissions are missing or different. Read-only: nothing is ever synchronized between orgs."
      />
      <Card className="space-y-3">
        <p className="text-sm text-slate-600">
          Pick a completed extraction from each org. For a fair audit, run the same scope and categories on both. Tip: select both orgs in
          New Extraction to compare them automatically when the runs finish.
        </p>
        <div className="grid gap-3 md:grid-cols-2">
          {(['left', 'right'] as const).map((side) => (
            <div key={side} className="space-y-2 rounded-md border border-slate-200 p-3">
              <label className="block text-sm">
                {side === 'left' ? 'Baseline org run (for example Prod)' : 'Org to check (for example UAT or Dev)'}
                <select
                  aria-label={side === 'left' ? 'Baseline run' : 'Compared run'}
                  className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2"
                  value={side === 'left' ? leftRun : rightRun}
                  onChange={(e) => pick(e.target.value, side)}
                >
                  <option value="">Select…</option>
                  {completed.map((r) => (
                    <option key={r.id} value={r.id}>
                      {runOption(r)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-sm">
                Label
                <input
                  aria-label={side === 'left' ? 'Baseline label' : 'Compared label'}
                  className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2"
                  maxLength={40}
                  placeholder={side === 'left' ? 'Prod' : 'UAT'}
                  value={side === 'left' ? leftLabel : rightLabel}
                  onChange={(e) => (side === 'left' ? setLeftLabel(e.target.value) : setRightLabel(e.target.value))}
                />
              </label>
            </div>
          ))}
        </div>
        <label className="block text-sm">
          Comparison name (optional)
          <input
            className="mt-1 w-full max-w-xl rounded-md border border-slate-300 px-2 py-2"
            maxLength={120}
            placeholder={`${leftLabel || 'Baseline'} vs ${rightLabel || 'Compared'}`}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {sameOrg ? (
          <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            Both runs come from the same Salesforce org (same verified Organization ID). The result shows changes over time, not differences
            between two environments.
          </p>
        ) : null}
        <ErrorBanner error={create.error as Error | null} />
        <div className="flex flex-wrap gap-2">
          <Button disabled={!leftRun || !rightRun || leftRun === rightRun || create.isPending} onClick={() => create.mutate()}>
            {create.isPending ? 'Comparing…' : 'Compare orgs'}
          </Button>
          <Button
            variant="secondary"
            disabled={!leftRun && !rightRun}
            onClick={() => {
              setLeftRun(rightRun);
              setRightRun(leftRun);
              setLeftLabel(rightLabel);
              setRightLabel(leftLabel);
            }}
          >
            Swap
          </Button>
        </div>
      </Card>
      <div className="mt-4">
        <Table
          headers={['Comparison', 'Baseline', 'Compared', 'Differences', 'Created', '']}
          rows={(list.data ?? []).map((c) => [
            c.name ?? c.id,
            `${c.left_label ?? 'Production'} · ${c.left_run_name ?? c.production_run_id}`,
            `${c.right_label ?? 'Sandbox'} · ${c.right_run_name ?? c.sandbox_run_id}`,
            Number(c.difference_count ?? 0).toLocaleString(),
            new Date(c.created_at).toLocaleString(),
            <Button variant="secondary" onClick={() => setSelected(c.id)}>
              View
            </Button>,
          ])}
        />
      </div>
      {selected ? <ComparisonDetail key={selected} id={selected} /> : null}
    </>
  );
}
