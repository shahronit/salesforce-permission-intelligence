import { useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ACCESS_TYPES,
  SUBJECT_TYPES,
  VALIDATION_RESULTS,
  accessTypeDef,
  guessMapping,
  mappingProblems,
  type SubjectType,
} from '@spi/shared';
import { api, apiUpload } from '../api';
import { Button, Card, ErrorBanner, PageHeader, Table } from '../components';
import { DownloadLink } from './RunFiles';

type RunRow = {
  id: string;
  name: string | null;
  status: string;
  environment_alias: string | null;
  environment_label: string | null;
  started_at: string | null;
  created_at: string;
};

type Detected = { accessType: string; accessTypeLabel: string; subjectType: SubjectType | 'column' | null; mapping: Record<string, string> };
type SheetMeta = { name: string; headers: string[]; rowCount: number; sample: string[][]; detected: Detected | null };
type Upload = { id: string; filename: string; sheets: SheetMeta[] };
type SheetConfig = { include: boolean; accessType: string; subjectType: SubjectType | 'column' | ''; mapping: Record<string, string> };
type Summary = { total: number; byResult: Record<string, number>; byAccessType: Array<{ accessType: string; label: string; counts: Record<string, number> }> };

const RESULT_STYLE: Record<string, string> = {
  Match: 'bg-emerald-50 text-emerald-800 ring-emerald-200',
  Mismatch: 'bg-red-50 text-red-800 ring-red-200',
  'Missing in org': 'bg-red-50 text-red-800 ring-red-200',
  'Extra in org': 'bg-amber-50 text-amber-800 ring-amber-200',
  'Needs review': 'bg-amber-50 text-amber-800 ring-amber-200',
};

function ResultBadge({ value }: { value: string }) {
  const cls = RESULT_STYLE[value] ?? 'bg-slate-100 text-slate-700 ring-slate-200';
  return <span className={`inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${cls}`}>{value}</span>;
}

const RESULT_HELP: Record<string, string> = {
  Match: 'The org agrees with the sheet.',
  Mismatch: 'Both have the item, but some values differ.',
  'Missing in org': 'The sheet expects access the org does not grant.',
  'Extra in org': 'The org grants access the sheet does not list.',
  'Needs review': 'Could not be decided automatically; see the explanation.',
  'Not in this run': 'Not extracted in this run, so not treated as missing.',
  'Subject not found': 'No such profile, permission set, user, or persona in the run.',
};

function runLabel(r: RunRow) {
  const when = new Date(r.started_at ?? r.created_at).toLocaleString();
  return `${r.name?.trim() || r.id} — ${r.environment_alias ?? '?'} (${r.environment_label ?? 'Unknown'}) — ${when}`;
}

function initialConfig(s: SheetMeta): SheetConfig {
  if (!s.detected) return { include: false, accessType: '', subjectType: '', mapping: {} };
  return { include: true, accessType: s.detected.accessType, subjectType: s.detected.subjectType ?? '', mapping: { ...s.detected.mapping } };
}

function configProblems(s: SheetMeta, c: SheetConfig) {
  const def = accessTypeDef(c.accessType);
  if (!def) return ['Choose what this sheet lists'];
  return mappingProblems(def, c, s.headers);
}

const SELECT = 'mt-1 w-full rounded-md border border-slate-300 px-2 py-2 text-sm';

function SheetCard({ sheet, config, onChange }: { sheet: SheetMeta; config: SheetConfig; onChange: (c: SheetConfig) => void }) {
  const def = accessTypeDef(config.accessType);
  const problems = config.include ? configProblems(sheet, config) : [];
  const setAccessType = (id: string) => {
    const next = accessTypeDef(id);
    if (!next) return onChange({ ...config, accessType: '', mapping: {} });
    const mapping = { ...guessMapping(next, sheet.headers) };
    for (const [k, v] of Object.entries(config.mapping)) if (next.fields.some((f) => f.id === k)) mapping[k] = v;
    const subjectType = config.subjectType && (config.subjectType === 'column' || next.subjects.includes(config.subjectType)) ? config.subjectType : '';
    onChange({ ...config, accessType: id, mapping, subjectType });
  };
  const setField = (field: string, header: string) => {
    const mapping = { ...config.mapping };
    if (header) mapping[field] = header;
    else delete mapping[field];
    onChange({ ...config, mapping });
  };
  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-sm font-semibold">
          <input
            type="checkbox"
            aria-label={`Check sheet ${sheet.name}`}
            checked={config.include}
            onChange={(e) => onChange({ ...config, include: e.target.checked })}
          />
          {sheet.name}
          <span className="font-normal text-slate-500">{sheet.rowCount.toLocaleString()} rows</span>
        </label>
        {sheet.detected ? (
          <span className="rounded-full bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-800 ring-1 ring-blue-200">
            Detected: {sheet.detected.accessTypeLabel}
          </span>
        ) : (
          <span className="text-xs text-slate-500">Layout not recognized. Map the columns to include it.</span>
        )}
      </div>
      {config.include ? (
        <>
          <div className="grid gap-3 md:grid-cols-2">
            <label className="text-sm">
              This sheet lists
              <select aria-label={`Access type for ${sheet.name}`} className={SELECT} value={config.accessType} onChange={(e) => setAccessType(e.target.value)}>
                <option value="">Choose…</option>
                {ACCESS_TYPES.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              Each row is for a
              <select
                aria-label={`Subject type for ${sheet.name}`}
                className={SELECT}
                value={config.subjectType}
                disabled={!def}
                onChange={(e) => onChange({ ...config, subjectType: e.target.value as SheetConfig['subjectType'] })}
              >
                <option value="">Choose…</option>
                {SUBJECT_TYPES.filter((s) => !def || def.subjects.includes(s.id)).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
                <option value="column">Read from a column (mixed)</option>
              </select>
            </label>
          </div>
          {def ? (
            <div className="grid gap-x-4 gap-y-2 md:grid-cols-3">
              {def.fields
                .filter((f) => f.kind !== 'subject_type' || config.subjectType === 'column')
                .map((f) => (
                  <label key={f.id} className="text-xs text-slate-700">
                    {f.label}
                    {f.required || (f.kind === 'subject_type' && config.subjectType === 'column') ? ' *' : ''}
                    <select
                      aria-label={`${sheet.name}: ${f.label}`}
                      className={SELECT}
                      value={config.mapping[f.id] ?? ''}
                      onChange={(e) => setField(f.id, e.target.value)}
                    >
                      <option value="">— not mapped —</option>
                      {sheet.headers.map((h) => (
                        <option key={h} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
            </div>
          ) : null}
          {problems.length ? (
            <ul className="list-disc space-y-0.5 pl-5 text-xs text-amber-800">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-emerald-700">Ready to check.</p>
          )}
        </>
      ) : null}
      <details className="text-xs">
        <summary className="cursor-pointer text-slate-600">Preview first rows</summary>
        <div className="mt-2">
          <Table headers={sheet.headers} rows={sheet.sample.map((r) => r.map((c) => c || '—'))} />
        </div>
      </details>
    </Card>
  );
}

function MappingStep({ upload, onChecked }: { upload: Upload; onChecked: (id: string) => void }) {
  const qc = useQueryClient();
  const [configs, setConfigs] = useState<SheetConfig[]>(() => upload.sheets.map(initialConfig));
  const [name, setName] = useState('');
  const included = configs.filter((c) => c.include);
  const blocked = configs.some((c, i) => c.include && configProblems(upload.sheets[i], c).length > 0);
  const check = useMutation({
    mutationFn: () =>
      api<{ id: string }>(`/api/validations/${upload.id}/check`, {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim() || undefined,
          sheets: configs.map((c, i) => ({
            sheetName: upload.sheets[i].name,
            include: c.include,
            accessType: c.accessType || ACCESS_TYPES[0].id,
            subjectType: c.subjectType || 'profile',
            mapping: c.mapping,
          })),
        }),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['validations'] });
      onChecked(upload.id);
    },
  });
  return (
    <div className="space-y-3">
      <h2 className="text-lg font-semibold">Step 3. Map the columns</h2>
      <p className="text-sm text-slate-600">
        {upload.filename}: {upload.sheets.length} sheet(s). Sheets in this app's export layout are mapped automatically. Flag columns accept TRUE/FALSE,
        Yes/No, Y/N, 1/0, or x/blank.
      </p>
      {upload.sheets.map((s, i) => (
        <SheetCard key={s.name} sheet={s} config={configs[i]} onChange={(c) => setConfigs((cur) => cur.map((x, j) => (j === i ? c : x)))} />
      ))}
      <Card className="flex flex-wrap items-end gap-3">
        <label className="text-sm">
          Name (optional)
          <input
            className="mt-1 block w-80 rounded-md border border-slate-300 px-2 py-2"
            maxLength={120}
            placeholder={upload.filename}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <Button disabled={!included.length || blocked || check.isPending} onClick={() => check.mutate()}>
          {check.isPending ? 'Checking…' : 'Check access'}
        </Button>
        {!included.length ? <span className="text-sm text-slate-500">Include at least one sheet.</span> : null}
      </Card>
      <ErrorBanner error={check.error as Error | null} />
    </div>
  );
}

function ResultsView({ id }: { id: string }) {
  const [result, setResult] = useState('');
  const [accessType, setAccessType] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const params = new URLSearchParams({ page: String(page), pageSize: '200' });
  if (result) params.set('result', result);
  if (accessType) params.set('accessType', accessType);
  if (search.trim()) params.set('q', search.trim());
  const detail = useQuery({
    queryKey: ['validation', id, result, accessType, search, page],
    queryFn: () => api<any>(`/api/validations/${id}?${params}`),
    placeholderData: (prev) => prev,
  });
  const v = detail.data?.validation;
  const summary: Summary | null = v?.summary ?? null;
  const total: number = detail.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / 200));
  if (detail.isLoading) return <p className="mt-4 text-sm text-slate-500">Loading results…</p>;
  if (!v) return <ErrorBanner error={detail.error as Error | null} />;
  if (!summary) return <p className="mt-4 text-sm text-slate-500">This upload has not been checked yet.</p>;
  const filter = (fn: () => void) => {
    fn();
    setPage(1);
  };
  return (
    <div className="mt-6 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{v.name || v.source_filename}</h2>
          <p className="text-sm text-slate-600">
            {v.source_filename} checked against run {detail.data.run?.name ?? v.run_id}
            {detail.data.run?.environment_alias ? ` (${detail.data.run.environment_alias})` : ''}. Read-only: nothing was changed in Salesforce.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <DownloadLink primary href={`/api/validations/${id}/export?format=xlsx`}>
            Download Excel
          </DownloadLink>
          <DownloadLink href={`/api/validations/${id}/export?format=csv`}>Download CSV</DownloadLink>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-4 lg:grid-cols-7">
        {VALIDATION_RESULTS.map((s) => (
          <button
            key={s}
            type="button"
            title={RESULT_HELP[s]}
            onClick={() => filter(() => setResult((cur) => (cur === s ? '' : s)))}
            className={`rounded-lg border p-3 text-left ${result === s ? 'border-blue-700 bg-blue-50' : 'border-slate-200 bg-white'}`}
          >
            <div className="text-xs font-medium uppercase tracking-wide text-slate-500">{s}</div>
            <div className="mt-1 text-2xl font-semibold">{(summary.byResult[s] ?? 0).toLocaleString()}</div>
          </button>
        ))}
      </div>
      <Table
        headers={['Access type', ...VALIDATION_RESULTS]}
        rows={summary.byAccessType.map((t) => [
          <button type="button" className="text-left text-blue-700 underline" onClick={() => filter(() => setAccessType(t.accessType))}>
            {t.label}
          </button>,
          ...VALIDATION_RESULTS.map((s) => (t.counts[s] ? t.counts[s].toLocaleString() : '—')),
        ])}
      />
      <Card className="grid gap-3 md:grid-cols-3">
        <label className="text-sm">
          Access type
          <select aria-label="Filter access type" className={SELECT} value={accessType} onChange={(e) => filter(() => setAccessType(e.target.value))}>
            <option value="">All access types</option>
            {summary.byAccessType.map((t) => (
              <option key={t.accessType} value={t.accessType}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Result
          <select aria-label="Filter result" className={SELECT} value={result} onChange={(e) => filter(() => setResult(e.target.value))}>
            <option value="">All results</option>
            {VALIDATION_RESULTS.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Search
          <input
            aria-label="Search results"
            className={SELECT}
            value={search}
            placeholder="Subject, object, field, explanation…"
            onChange={(e) => filter(() => setSearch(e.target.value))}
          />
        </label>
      </Card>
      <div className="flex items-center justify-between text-sm text-slate-600">
        <span>
          {total.toLocaleString()} matching row(s){pages > 1 ? ` · page ${page} of ${pages}` : ''}
        </span>
        {pages > 1 ? (
          <div className="flex gap-2">
            <Button variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
              Previous
            </Button>
            <Button variant="secondary" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>
              Next
            </Button>
          </div>
        ) : null}
      </div>
      <Table
        headers={['Sheet row', 'Subject', 'Access type', 'Item', 'Expected (sheet)', 'Org value', 'Result', 'Explanation']}
        rows={(detail.data.rows as any[]).map((r) => [
          r.source_row ? `${r.source_sheet} #${r.source_row}` : '—',
          <span>
            {r.subject}
            {r.subject_type ? <span className="block text-xs text-slate-500">{SUBJECT_TYPES.find((s) => s.id === r.subject_type)?.label ?? r.subject_type}</span> : null}
          </span>,
          accessTypeDef(r.access_type)?.label ?? r.access_type,
          <span className="break-all">{r.item || '—'}</span>,
          r.expected || '—',
          r.actual || '—',
          <ResultBadge value={r.result} />,
          r.explanation,
        ])}
      />
    </div>
  );
}

function UploadStep({ runId, onUploaded }: { runId: string; onUploaded: (u: Upload) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [tplType, setTplType] = useState(ACCESS_TYPES[0].id);
  const [tplSubject, setTplSubject] = useState<SubjectType>('profile');
  const tplDef = accessTypeDef(tplType)!;
  const subjectOk = tplDef.subjects.includes(tplSubject) ? tplSubject : tplDef.subjects[0];
  const upload = useMutation({
    mutationFn: (file: File) => apiUpload<Upload>(`/api/validations/upload?runId=${encodeURIComponent(runId)}`, file),
    onSuccess: onUploaded,
  });
  const take = (files: FileList | null) => {
    const f = files?.[0];
    if (f) upload.mutate(f);
  };
  return (
    <Card className="space-y-3">
      <h2 className="text-lg font-semibold">Step 2. Upload your sheet</h2>
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          take(e.dataTransfer.files);
        }}
        className={`rounded-lg border-2 border-dashed p-6 text-center text-sm ${dragging ? 'border-blue-600 bg-blue-50' : 'border-slate-300'}`}
      >
        <p className="text-slate-700">Drop a .csv or .xlsx file here, or</p>
        <div className="mt-2">
          <Button disabled={upload.isPending} onClick={() => input.current?.click()}>
            {upload.isPending ? 'Reading file…' : 'Choose file'}
          </Button>
        </div>
        <input
          ref={input}
          type="file"
          aria-label="Upload sheet"
          accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          className="hidden"
          onChange={(e) => {
            take(e.target.files);
            e.target.value = '';
          }}
        />
        <p className="mt-2 text-xs text-slate-500">Up to 20 MB. Every worksheet in an Excel file is read. The file stays on this computer.</p>
      </div>
      <ErrorBanner error={upload.error as Error | null} />
      <details className="text-sm">
        <summary className="cursor-pointer text-slate-700">Need a starting point? Download a blank template</summary>
        <div className="mt-2 flex flex-wrap items-end gap-3">
          <label className="text-sm">
            Access type
            <select aria-label="Template access type" className={SELECT} value={tplType} onChange={(e) => setTplType(e.target.value)}>
              {ACCESS_TYPES.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm">
            For
            <select aria-label="Template subject type" className={SELECT} value={subjectOk} onChange={(e) => setTplSubject(e.target.value as SubjectType)}>
              {SUBJECT_TYPES.filter((s) => tplDef.subjects.includes(s.id)).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          <DownloadLink href={`/api/validations/template?accessType=${tplType}&subjectType=${subjectOk}`}>Download template (CSV)</DownloadLink>
        </div>
        <p className="mt-2 text-xs text-slate-500">
          You can also upload an Excel or CSV file downloaded from this app (for example Profile Object Permissions) after editing it to show the access you
          expect.
        </p>
      </details>
    </Card>
  );
}

export default function Validate() {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const runId = params.get('run') ?? '';
  const runs = useQuery({ queryKey: ['runs'], queryFn: () => api<RunRow[]>('/api/runs') });
  const completed = useMemo(() => (runs.data ?? []).filter((r) => r.status.startsWith('Completed')), [runs.data]);
  const history = useQuery({
    queryKey: ['validations', runId],
    queryFn: () => api<any[]>(`/api/validations?runId=${encodeURIComponent(runId)}`),
    enabled: Boolean(runId),
  });
  const [upload, setUpload] = useState<Upload | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => api(`/api/validations/${id}`, { method: 'DELETE' }),
    onSuccess: (_r, id) => {
      if (selected === id) setSelected(null);
      void qc.invalidateQueries({ queryKey: ['validations'] });
    },
  });
  const pickRun = (id: string) => {
    setUpload(null);
    setSelected(null);
    setParams(id ? { run: id } : {});
  };
  return (
    <>
      <PageHeader
        title="Validate Against Sheet"
        subtitle="Upload a CSV or Excel sheet of the access you expect for users, profiles, permission sets, or personas, and check it against what was extracted from the org. Optional, and read-only: nothing is changed in Salesforce."
      />
      <Card className="space-y-2">
        <h2 className="text-lg font-semibold">Step 1. Choose the run to check</h2>
        <label className="block text-sm">
          Completed run
          <select aria-label="Run to validate" className={`${SELECT} max-w-3xl`} value={runId} onChange={(e) => pickRun(e.target.value)}>
            <option value="">Select…</option>
            {completed.map((r) => (
              <option key={r.id} value={r.id}>
                {runLabel(r)}
              </option>
            ))}
          </select>
        </label>
        <p className="text-xs text-slate-500">
          Only what the run extracted can be checked. Items outside its scope or categories are reported as "Not in this run", never as missing.
        </p>
      </Card>

      {runId ? (
        <div className="mt-4 space-y-4">
          {(history.data ?? []).length ? (
            <div>
              <h3 className="mb-2 text-sm font-semibold text-slate-900">Previous checks for this run</h3>
              <Table
                headers={['Name', 'File', 'Status', 'Match', 'Differences', 'Checked', '']}
                rows={(history.data ?? []).map((h) => {
                  const by = (h.summary?.byResult ?? {}) as Record<string, number>;
                  const diffs = (by.Mismatch ?? 0) + (by['Missing in org'] ?? 0) + (by['Extra in org'] ?? 0);
                  return [
                    h.name || '—',
                    <span className="break-all">{h.source_filename}</span>,
                    h.status === 'Completed' ? 'Checked' : 'Not checked yet',
                    h.summary ? (by.Match ?? 0).toLocaleString() : '—',
                    h.summary ? diffs.toLocaleString() : '—',
                    h.checked_at ? new Date(h.checked_at).toLocaleString() : '—',
                    <div className="flex gap-2">
                      {h.summary ? (
                        <Button variant="secondary" onClick={() => setSelected(h.id)}>
                          View
                        </Button>
                      ) : null}
                      <Button variant="ghost" disabled={remove.isPending} onClick={() => remove.mutate(h.id)}>
                        Delete
                      </Button>
                    </div>,
                  ];
                })}
              />
            </div>
          ) : null}
          {upload ? (
            <div className="flex items-center gap-3">
              <Button
                variant="secondary"
                onClick={() => {
                  setUpload(null);
                  setSelected(null);
                }}
              >
                Upload a different file
              </Button>
            </div>
          ) : (
            <UploadStep
              runId={runId}
              onUploaded={(u) => {
                setUpload(u);
                setSelected(null);
                void qc.invalidateQueries({ queryKey: ['validations'] });
              }}
            />
          )}
          {upload && !selected ? <MappingStep key={upload.id} upload={upload} onChecked={setSelected} /> : null}
          {selected ? <ResultsView key={selected} id={selected} /> : null}
        </div>
      ) : null}
    </>
  );
}
