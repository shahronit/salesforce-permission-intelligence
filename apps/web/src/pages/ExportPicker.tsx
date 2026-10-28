import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { Button, Card, ErrorBanner } from '../components';

export type ExportSheet = {
  key: string;
  name: string;
  category: string;
  description: string;
  rowCount: number;
  columns: Array<{ name: string; label: string }>;
};

export type ExportFormat = 'xlsx' | 'csv';

type ExportResult = { fileId: string; filename: string; sheets: number; rows: number; omitted: string[] };

/** Starts a browser download of a registered file. */
export function triggerDownload(fileId: string, filename: string) {
  const a = document.createElement('a');
  a.href = `/api/files/${fileId}`;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

type Selection = Record<string, string[]>;

function initialSelection(sheets: ExportSheet[], only?: string[]): Selection {
  const out: Selection = {};
  for (const s of sheets) {
    if (s.rowCount === 0) continue;
    if (only && !only.includes(s.key)) continue;
    out[s.key] = s.columns.map((c) => c.name);
  }
  return out;
}

export default function ExportPicker({
  runId,
  format: initialFormat,
  only,
  onClose,
}: {
  runId: string;
  format: ExportFormat;
  /** Pre-select just these sheet keys (for a single-CSV download). */
  only?: string[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const sheetsQuery = useQuery({
    queryKey: ['export-sheets', runId],
    queryFn: () => api<{ sheets: ExportSheet[] }>(`/api/runs/${runId}/export-sheets`),
  });
  const sheets = useMemo(() => sheetsQuery.data?.sheets ?? [], [sheetsQuery.data]);
  const [format, setFormat] = useState<ExportFormat>(initialFormat);
  const [selection, setSelection] = useState<Selection>({});
  const [expanded, setExpanded] = useState<string | null>(null);
  const [includeScope, setIncludeScope] = useState(!only);
  const [includeDictionary, setIncludeDictionary] = useState(!only);
  const [done, setDone] = useState<ExportResult | null>(null);

  const onlyKey = only?.join(',') ?? '';
  useEffect(() => {
    if (sheets.length) setSelection(initialSelection(sheets, onlyKey ? onlyKey.split(',') : undefined));
  }, [sheets, onlyKey]);

  const withRows = sheets.filter((s) => s.rowCount > 0);
  const empty = sheets.filter((s) => s.rowCount === 0);
  const chosen = withRows.filter((s) => selection[s.key]?.length);
  const singleCsv = format === 'csv' && chosen.length === 1 && !includeScope && !includeDictionary;

  const run = useMutation({
    mutationFn: () =>
      api<ExportResult>(`/api/runs/${runId}/exports`, {
        method: 'POST',
        body: JSON.stringify({
          format: format === 'csv' && !singleCsv ? 'zip' : format,
          sheets: chosen.map((s) => ({ key: s.key, columns: selection[s.key] })),
          includeScope,
          includeDictionary,
        }),
      }),
    onSuccess: (res) => {
      setDone(res);
      triggerDownload(res.fileId, res.filename);
      void qc.invalidateQueries({ queryKey: ['run', runId] });
    },
  });

  const toggleSheet = (s: ExportSheet) =>
    setSelection((cur) => {
      const next = { ...cur };
      if (next[s.key]?.length) delete next[s.key];
      else next[s.key] = s.columns.map((c) => c.name);
      return next;
    });

  const toggleColumn = (s: ExportSheet, col: string) =>
    setSelection((cur) => {
      const have = new Set(cur[s.key] ?? []);
      if (have.has(col)) have.delete(col);
      else have.add(col);
      const next = { ...cur, [s.key]: s.columns.map((c) => c.name).filter((c) => have.has(c)) };
      if (!next[s.key].length) delete next[s.key];
      return next;
    });

  return (
    <Card className="space-y-4 border-blue-200">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">Choose sheets and columns to download</h2>
          <p className="mt-1 text-sm text-slate-600">
            Sheets with no rows in this run are left out. File names include the run name, environment, and time, and never repeat.
          </p>
        </div>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>

      <div className="flex flex-wrap gap-4 text-sm" role="radiogroup" aria-label="File format">
        <label className="flex items-center gap-2">
          <input type="radio" checked={format === 'xlsx'} onChange={() => setFormat('xlsx')} />
          Excel workbook (.xlsx)
        </label>
        <label className="flex items-center gap-2">
          <input type="radio" checked={format === 'csv'} onChange={() => setFormat('csv')} />
          CSV ({singleCsv ? 'one .csv file' : 'ZIP of .csv files'})
        </label>
      </div>

      <ErrorBanner error={(sheetsQuery.error as Error | null) ?? (run.error as Error | null)} />
      {sheetsQuery.isLoading ? <p className="text-sm text-slate-500">Loading sheets…</p> : null}

      {withRows.length ? (
        <div>
          <div className="mb-2 flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => setSelection(initialSelection(sheets))}>
              Select all
            </Button>
            <Button variant="secondary" onClick={() => setSelection({})}>
              Clear all
            </Button>
          </div>
          <ul className="divide-y divide-slate-100 rounded-md border border-slate-200">
            {withRows.map((s) => {
              const cols = selection[s.key] ?? [];
              return (
                <li key={s.key} className="px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex items-center gap-2 text-sm">
                      <input type="checkbox" aria-label={`Include ${s.name}`} checked={cols.length > 0} onChange={() => toggleSheet(s)} />
                      <span className="font-medium">{s.name}</span>
                      <span className="text-slate-500">{s.rowCount.toLocaleString()} rows</span>
                    </label>
                    <button
                      type="button"
                      className="text-sm text-blue-700 underline"
                      onClick={() => setExpanded((e) => (e === s.key ? null : s.key))}
                      aria-expanded={expanded === s.key}
                    >
                      Columns ({cols.length} of {s.columns.length})
                    </button>
                  </div>
                  {expanded === s.key ? (
                    <div className="mt-2 rounded-md bg-slate-50 p-2">
                      <div className="mb-2 flex gap-3 text-xs">
                        <button type="button" className="text-blue-700 underline" onClick={() => setSelection((c) => ({ ...c, [s.key]: s.columns.map((x) => x.name) }))}>
                          All columns
                        </button>
                        <button
                          type="button"
                          className="text-blue-700 underline"
                          onClick={() =>
                            setSelection((c) => {
                              const next = { ...c };
                              delete next[s.key];
                              return next;
                            })
                          }
                        >
                          None
                        </button>
                      </div>
                      <div className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
                        {s.columns.map((c) => (
                          <label key={c.name} className="flex items-center gap-2 text-sm">
                            <input type="checkbox" checked={cols.includes(c.name)} onChange={() => toggleColumn(s, c.name)} />
                            {c.label}
                          </label>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : sheetsQuery.data ? (
        <p className="text-sm text-slate-500">This run has no exported rows yet.</p>
      ) : null}

      {empty.length ? (
        <details className="text-sm text-slate-600">
          <summary className="cursor-pointer">{empty.length} sheet(s) have no rows and are not offered</summary>
          <p className="mt-1">
            {empty.map((s) => s.name).join(', ')}. Check the Coverage Matrix to see whether each category was not selected, outside the scope, or failed.
          </p>
        </details>
      ) : null}

      <div className="flex flex-wrap gap-4 text-sm">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={includeScope} onChange={() => setIncludeScope((v) => !v)} />
          Include the Scope sheet
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={includeDictionary} onChange={() => setIncludeDictionary((v) => !v)} />
          Include the Data Dictionary
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={!chosen.length || run.isPending} onClick={() => run.mutate()}>
          {run.isPending ? 'Preparing…' : `Download ${chosen.length} sheet(s)`}
        </Button>
        {done ? (
          <span className="text-sm text-emerald-800" role="status">
            Downloaded {done.filename} ({done.rows.toLocaleString()} rows).
          </span>
        ) : null}
      </div>
    </Card>
  );
}
