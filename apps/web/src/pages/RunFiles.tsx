import type { ReactNode } from 'react';
import { columnLabel } from '@spi/shared';
import { Card, Table } from '../components';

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

export function RunFiles({ files }: { files: GeneratedFile[] | undefined }) {
  const list = [...(files ?? [])].sort(
    (a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9) || a.filename.localeCompare(b.filename),
  );
  const workbook = list.find((f) => f.kind === 'xlsx' && f.verified);
  const zip = list.find((f) => f.kind === 'zip' && f.verified);
  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="text-sm text-slate-600">
            <p className="font-medium text-slate-900">Download reports</p>
            <p>The Excel workbook has one formatted, filterable table per category plus a summary sheet. The ZIP has the same tables as CSV files (UTF-8, opens in Excel).</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {workbook ? (
              <DownloadLink href={`/api/files/${workbook.id}`} filename={workbook.filename} primary>
                Download Excel ({formatBytes(workbook.byte_size)})
              </DownloadLink>
            ) : null}
            {zip ? (
              <DownloadLink href={`/api/files/${zip.id}`} filename={zip.filename}>
                Download all CSV (ZIP, {formatBytes(zip.byte_size)})
              </DownloadLink>
            ) : null}
            {!workbook && !zip ? <span className="text-sm text-slate-500">No reports generated for this run yet.</span> : null}
          </div>
        </div>
      </Card>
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
            <a className="text-blue-700 underline" href={`/api/files/${f.id}`} download={f.filename}>
              Download
            </a>
          ) : (
            'Not ready'
          ),
        ])}
      />
    </div>
  );
}
