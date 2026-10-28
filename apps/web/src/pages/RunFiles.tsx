import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { columnLabel } from '@spi/shared';
import { Button, Card, Table } from '../components';
import ExportPicker, { type ExportFormat } from './ExportPicker';

type GeneratedFile = {
  id: string;
  kind: string;
  category: string | null;
  filename: string;
  row_count: number | null;
  byte_size: number | null;
  verified: number;
  created_at: string;
};

const KIND_LABEL: Record<string, string> = { xlsx: 'Excel workbook', zip: 'ZIP of CSV files', csv: 'CSV' };
const KIND_ORDER: Record<string, number> = { xlsx: 0, zip: 1, csv: 2 };
/** CSV files that are not one of the data sheets, so they have no column picker. */
const FIXED_CSV = new Set(['scope', 'dictionary']);

export function formatBytes(bytes: number | null | undefined) {
  if (bytes == null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

export function DownloadLink({ href, filename, children, primary }: { href: string; filename?: string; children: ReactNode; primary?: boolean }) {
  const cls = primary
    ? 'bg-blue-700 text-white hover:bg-blue-800'
    : 'bg-white text-slate-800 border border-slate-300 hover:bg-slate-50';
  return (
    <a href={href} download={filename ?? ''} className={`inline-flex items-center justify-center rounded-md px-3 py-2 text-sm font-medium ${cls}`}>
      {children}
    </a>
  );
}

type Picker = { format: ExportFormat; only?: string[] } | null;

export function RunFiles({ runId, files }: { runId: string; files: GeneratedFile[] | undefined }) {
  const [picker, setPicker] = useState<Picker>(null);
  const all = [...(files ?? [])].sort(
    (a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9) || a.filename.localeCompare(b.filename),
  );
  const custom = all.filter((f) => f.category === 'custom_export').sort((a, b) => b.created_at.localeCompare(a.created_at));
  const list = all.filter((f) => f.category !== 'custom_export');
  const workbook = list.find((f) => f.kind === 'xlsx' && f.verified);
  const zip = list.find((f) => f.kind === 'zip' && f.verified);
  const open = (p: Picker) => {
    setPicker(p);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="text-sm text-slate-600">
            <p className="font-medium text-slate-900">Download reports</p>
            <p>Choose the sheets and columns you need, then download them as an Excel workbook or CSV files. Empty sheets are never included.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => open({ format: 'xlsx' })}>Download Excel…</Button>
            <Button variant="secondary" onClick={() => open({ format: 'csv' })}>
              Download all CSV (ZIP)…
            </Button>
          </div>
        </div>
        {workbook || zip ? (
          <p className="mt-3 text-xs text-slate-500">
            Full reports with every column:{' '}
            {workbook ? (
              <a className="text-blue-700 underline" href={`/api/files/${workbook.id}`} download={workbook.filename}>
                Excel ({formatBytes(workbook.byte_size)})
              </a>
            ) : null}
            {workbook && zip ? ' · ' : null}
            {zip ? (
              <a className="text-blue-700 underline" href={`/api/files/${zip.id}`} download={zip.filename}>
                CSV ZIP ({formatBytes(zip.byte_size)})
              </a>
            ) : null}
          </p>
        ) : (
          <p className="mt-3 text-xs text-slate-500">No full reports were generated for this run yet. You can still build a download from the extracted data.</p>
        )}
        <p className="mt-2 text-xs text-slate-500">
          Optional: have a sheet of expected access for users, profiles, or personas?{' '}
          <Link className="text-blue-700 underline" to={`/validate?run=${encodeURIComponent(runId)}`}>
            Validate this run against your sheet
          </Link>
        </p>
      </Card>

      {picker ? <ExportPicker key={`${picker.format}-${picker.only?.join(',') ?? 'all'}`} runId={runId} format={picker.format} only={picker.only} onClose={() => setPicker(null)} /> : null}

      {custom.length ? (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-slate-900">Your downloads</h3>
          <Table
            headers={['File', 'Type', 'Rows', 'Size', 'Created', '']}
            rows={custom.map((f) => [
              <span className="break-all font-mono text-xs">{f.filename}</span>,
              KIND_LABEL[f.kind] ?? f.kind,
              f.kind === 'zip' ? `${f.row_count ?? 0} files` : (f.row_count ?? 0).toLocaleString(),
              formatBytes(f.byte_size),
              new Date(f.created_at).toLocaleString(),
              <a className="text-blue-700 underline" href={`/api/files/${f.id}`} download={f.filename}>
                Download again
              </a>,
            ])}
          />
        </div>
      ) : null}

      <Table
        headers={['File', 'Type', 'Contents', 'Rows', 'Size', 'Verified', '']}
        rows={list.map((f) => [
          <span className="break-all font-mono text-xs">{f.filename}</span>,
          KIND_LABEL[f.kind] ?? f.kind,
          f.category ? columnLabel(f.category) : '—',
          <span className="whitespace-nowrap">
            {f.row_count == null ? '—' : f.kind === 'zip' ? `${f.row_count} files` : f.row_count.toLocaleString()}
          </span>,
          <span className="whitespace-nowrap">{formatBytes(f.byte_size)}</span>,
          f.verified ? 'Yes' : 'No',
          f.verified ? (
            <span className="flex gap-3 whitespace-nowrap">
              <a className="text-blue-700 underline" href={`/api/files/${f.id}`} download={f.filename}>
                Download
              </a>
              {f.kind === 'csv' && !FIXED_CSV.has(f.category ?? '') ? (
                <button type="button" className="text-blue-700 underline" onClick={() => open({ format: 'csv', only: [f.filename.replace(/(_\d+)?\.csv$/i, '')] })}>
                  Choose columns
                </button>
              ) : null}
            </span>
          ) : (
            'Not ready'
          ),
        ])}
      />
    </div>
  );
}
