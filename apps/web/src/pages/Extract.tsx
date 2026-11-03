import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { DEFAULT_CATEGORY_IDS, suggestRunName } from '@spi/shared';
import { api } from '../api';
import { Download } from 'lucide-react';
import { Button, Card, ErrorBanner, IconBadge, PageHeader, StatusBadge } from '../components';
import ScopePicker, { EMPTY_SCOPE, scopeProblem, toRunScope, type ScopeState } from './ScopePicker';

const STEPS = ['Org', 'Who to include', 'What to pull', 'File type', 'Review'];

export default function Extract() {
  const nav = useNavigate();
  const [step, setStep] = useState(0);
  const [envIds, setEnvIds] = useState<string[]>([]);
  const [personaMode, setPersonaMode] = useState<'both' | 'business' | 'assignments'>('both');
  const [categories, setCategories] = useState<string[]>([...DEFAULT_CATEGORY_IDS]);
  const [outputFormat, setOutputFormat] = useState<'both' | 'xlsx' | 'csv'>('both');
  const [opts, setOpts] = useState({
    includeUnassignedPermissionSets: true,
    includeInactiveUsers: false,
    includeDataDictionary: true,
    runValidation: true,
    compareEnvironments: false,
    generateEffectiveAccess: true,
    zipCsv: true,
  });
  const [scopeState, setScopeState] = useState<ScopeState>(EMPTY_SCOPE);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const suggestedName = suggestRunName(scopeState.users, scopeState.useApp ? scopeState.app?.app.label : null);
  const runName = nameDraft ?? suggestedName;
  const multiOrg = envIds.length > 1;
  useEffect(() => setOpts((o) => ({ ...o, compareEnvironments: multiOrg })), [multiOrg]);
  const envs = useQuery({ queryKey: ['envs'], queryFn: () => api<any[]>('/api/environments') });
  const caps = useQuery({ queryKey: ['caps'], queryFn: () => api<any>('/api/capabilities') });
  const cats = useQuery({ queryKey: ['cats'], queryFn: () => api<any[]>('/api/categories') });
  const lookupEnvId = envIds[0];
  useEffect(() => setScopeState(EMPTY_SCOPE), [lookupEnvId]);
  const lookupEnv = (envs.data ?? []).find((e) => e.id === lookupEnvId);
  const scope = toRunScope(scopeState, lookupEnv?.verified_org_id ?? null);
  const problem = scopeProblem(scopeState);
  const runConfig = () => ({ name: runName.trim() || suggestedName, environmentIds: envIds, personaMode, categories, outputFormat, ...opts, scope });
  const run = useMutation({
    mutationFn: () =>
      api<{ runIds: string[] }>('/api/runs', {
        method: 'POST',
        body: JSON.stringify(runConfig()),
      }),
    onSuccess: (res) => nav(`/runs/${res.runIds[0]}`),
  });

  const warnings = useMemo(() => {
    const list = caps.data?.categories ?? [];
    return list.filter((c: any) => categories.includes(c.id) && c.warning);
  }, [caps.data, categories]);

  return (
    <>
      <PageHeader
        title="Pull permissions"
        subtitle="Choose an org and what to include. This only reads Salesforce. It never changes it."
        icon={
          <IconBadge tone="magenta">
            <Download className="h-5 w-5" />
          </IconBadge>
        }
      />
      <ol className="mb-6 flex flex-wrap gap-2 text-sm">
        {STEPS.map((s, i) => (
          <li
            key={s}
            className={`rounded-full px-3 py-1 font-extrabold ${i === step ? 'bg-indigo-600 text-white shadow-md' : 'bg-white/80 text-indigo-800'}`}
          >
            {i + 1}. {s}
          </li>
        ))}
      </ol>
      <ErrorBanner error={run.error as Error | null} />

      {step === 0 && (
        <div className="grid gap-3 md:grid-cols-2">
          {(envs.data ?? []).map((e) => (
            <button
              key={e.id}
              onClick={() => setEnvIds((cur) => (cur.includes(e.id) ? cur.filter((x) => x !== e.id) : [...cur, e.id]))}
              className={`spi-pop rounded-3xl border p-4 text-left ${envIds.includes(e.id) ? 'border-indigo-500 bg-indigo-50' : 'border-white bg-white/80'}`}
            >
              <div className="flex items-center justify-between">
                <div className="font-semibold">
                  {e.alias} <span className="font-normal text-slate-500">· {e.label}</span>
                </div>
                <StatusBadge value={e.status} />
              </div>
              <p className="mt-2 text-sm text-slate-600">{e.org_name ?? e.alias}</p>
              <p className="text-xs text-slate-500">Org ID: {e.verified_org_id ?? 'Not verified'}</p>
              <p className="text-xs text-slate-500">API {e.api_version ?? '—'} · {e.instance_name ?? e.instance_url ?? ''}</p>
              <p className="text-xs text-slate-500">Last check: {e.last_validated_at ?? '—'}</p>
            </button>
          ))}
          {!envs.data?.length ? <Card>No orgs yet. Connect Salesforce first.</Card> : null}
          <div className="md:col-span-2">
            <Button variant="secondary" to="/environments">
              Connect Salesforce
            </Button>
          </div>
        </div>
      )}

      {step === 1 && (
        <div className="space-y-4">
          <Card>
            <p className="text-sm text-indigo-800/80">A Profile is not automatically a job role. Suggested mappings stay Proposed until you approve them.</p>
            {(['both', 'business', 'assignments'] as const).map((m) => (
              <label key={m} className="mt-3 flex items-center gap-2 text-sm">
                <input type="radio" checked={personaMode === m} onChange={() => setPersonaMode(m)} />
                {m === 'both' ? 'Job roles and Salesforce assignments (recommended)' : m === 'business' ? 'Job roles only' : 'Salesforce assignments only'}
              </label>
            ))}
          </Card>
          {envIds.length > 1 ? (
            <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
              Lookups use {lookupEnv?.label ?? 'the first'} environment ({lookupEnv?.org_name ?? lookupEnv?.alias}). Other orgs are matched by
              permission set and app API name, never by record ID, and the user filter is not applied there.
            </p>
          ) : null}
          {envIds[0] ? <ScopePicker key={envIds[0]} envId={envIds[0]} value={scopeState} onChange={setScopeState} /> : null}
          {problem ? <p className="text-sm text-amber-700">{problem}</p> : null}
        </div>
      )}

      {step === 2 && (
        <Card>
          <div className="mb-3 flex gap-2">
            <Button variant="secondary" onClick={() => setCategories((cats.data ?? []).map((c: any) => c.id))}>
              Select all
            </Button>
            <Button variant="secondary" onClick={() => setCategories([])}>
              Clear all
            </Button>
          </div>
          <div className="grid gap-2 md:grid-cols-2">
            {(cats.data ?? []).map((c: any) => (
              <label key={c.id} className="flex items-start gap-2 rounded-md border border-slate-200 p-3 text-sm">
                <input
                  type="checkbox"
                  checked={categories.includes(c.id)}
                  onChange={() =>
                    setCategories((cur) => (cur.includes(c.id) ? cur.filter((x) => x !== c.id) : [...cur, c.id]))
                  }
                />
                <span>
                  <span className="font-medium">{c.label}</span>
                  <span className="mt-1 block text-slate-600">{c.description}</span>
                  {c.mcpGap ? <span className="mt-1 block text-amber-700">{c.mcpGap}</span> : null}
                </span>
              </label>
            ))}
          </div>
        </Card>
      )}

      {step === 3 && (
        <Card>
          <div className="space-y-2 text-sm">
            {(['both', 'xlsx', 'csv'] as const).map((o) => (
              <label key={o} className="flex gap-2">
                <input type="radio" checked={outputFormat === o} onChange={() => setOutputFormat(o)} />
                {o === 'both' ? 'Excel and CSV (default)' : o === 'xlsx' ? 'Excel workbook' : 'CSV files'}
              </label>
            ))}
          </div>
          <details className="mt-4 text-sm">
            <summary className="cursor-pointer font-medium">Advanced options</summary>
            <div className="mt-2 space-y-2">
              {Object.entries(opts).map(([k, v]) => (
                <label key={k} className="flex gap-2">
                  <input type="checkbox" checked={v} onChange={() => setOpts((o) => ({ ...o, [k]: !v }))} />
                  {k.replace(/([A-Z])/g, ' $1')}
                </label>
              ))}
            </div>
          </details>
        </Card>
      )}

      {step === 4 && (
        <Card className="space-y-2 text-sm">
          <label className="block">
            <strong>Name this pull</strong>
            <input
              aria-label="Run name"
              className="mt-1 block w-full max-w-xl rounded-md border border-slate-300 px-2 py-2"
              value={runName}
              maxLength={120}
              placeholder={suggestedName}
              onChange={(e) => setNameDraft(e.target.value)}
            />
            <span className="mt-1 block text-xs text-slate-500">
              Shown in Results and used in file names. Suggested from the selected users' job title
              {nameDraft !== null && nameDraft !== suggestedName ? (
                <>
                  {' '}
                  (
                  <button type="button" className="text-blue-700 underline" onClick={() => setNameDraft(null)}>
                    use "{suggestedName}"
                  </button>
                  )
                </>
              ) : null}
              .
            </span>
          </label>
          <p>
            <strong>Environments:</strong> {envIds.length}{' '}
            {multiOrg ? `(${(envs.data ?? []).filter((e) => envIds.includes(e.id)).map((e) => e.alias).join(', ')})` : null}
          </p>
          {multiOrg ? (
            <label className="flex items-start gap-2 rounded-md border border-blue-200 bg-blue-50 p-3">
              <input
                type="checkbox"
                checked={opts.compareEnvironments}
                onChange={() => setOpts((o) => ({ ...o, compareEnvironments: !o.compareEnvironments }))}
              />
              <span>
                <span className="font-medium">Compare these orgs when the pulls finish</span>
                <span className="block text-indigo-800/70">
                  Shows what is missing or different in each org. The first Production org is the baseline. Nothing is copied between orgs.
                </span>
              </span>
            </label>
          ) : null}
          <p>
            <strong>Job-role mode:</strong> {personaMode}
          </p>
          <p>
            <strong>Categories:</strong> {categories.length}
          </p>
          <p>
            <strong>Output:</strong> {outputFormat}
          </p>
          <p>
            <strong>Effective access:</strong> {opts.generateEffectiveAccess ? 'Enabled (qualified assessment)' : 'Off'}
          </p>
          <div data-testid="scope-summary">
            <strong>Scope:</strong>{' '}
            {scope ? (
              <>
                Scoped pull — not the whole org
                <ul className="ml-5 mt-1 list-disc">
                  {scope.users.length ? <li>Users: {scope.users.map((u) => u.name).join(', ')}</li> : null}
                  {scope.permissionSetIds.length ? <li>Permission sets: {scope.permissionSetIds.length} selected</li> : <li>Permission sets: all</li>}
                  {scope.app ? (
                    <li>
                      App: {scope.app.label} ({scope.app.objectApiNames.length} object(s): {scope.app.objectApiNames.join(', ') || 'none'})
                    </li>
                  ) : (
                    <li>App: none (all objects)</li>
                  )}
                </ul>
                {envIds.length > 1 ? (
                  <p className="mt-1 text-amber-700">
                    Permission set IDs differ across orgs. Other environments are matched by permission set name; users are not filtered there.
                  </p>
                ) : null}
              </>
            ) : (
              'Whole org'
            )}
          </div>
          {warnings.map((w: any) => (
            <p key={w.id} className="text-amber-700">
              {w.id}: {w.warning}
            </p>
          ))}
        </Card>
      )}

      <div className="mt-4 flex flex-wrap gap-2">
        <Button variant="secondary" disabled={step === 0} onClick={() => setStep((s) => s - 1)}>
          Back
        </Button>
        {step < 4 ? (
          <Button
            disabled={(step === 0 && envIds.length === 0) || (step === 1 && !!problem)}
            onClick={() => setStep((s) => s + 1)}
          >
            Next
          </Button>
        ) : (
          <>
            <Button
              variant="secondary"
              onClick={() =>
                api('/api/run-configs', { method: 'POST', body: JSON.stringify({ name: 'Saved extraction', config: runConfig() }) })
              }
            >
              Save this setup
            </Button>
            <Button disabled={run.isPending || envIds.length === 0 || !!problem} onClick={() => run.mutate()}>
              {run.isPending ? 'Starting…' : 'Pull permissions now'}
            </Button>
          </>
        )}
      </div>
    </>
  );
}
