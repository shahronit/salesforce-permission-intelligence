import type { ReactNode } from 'react';
import { ACCESS_TYPES, SUBJECT_TYPES, accessTypeDef, guessMapping, mappingProblems, type SubjectType } from '@spi/shared';
import { Card, Table } from './components';

export type Detected = { accessType: string; accessTypeLabel: string; subjectType: SubjectType | 'column' | null; mapping: Record<string, string> };
export type WideDetected = { accessType: string; itemColumn: string; objectColumn?: string; subjectColumns: string[]; subjectsAsRows?: boolean };
export type BlockDetected = {
  headingRow: number;
  blockCount: number;
  hasApiColumn: boolean;
  labelRows: Array<{ row: number; label: string; subjectType: string | null; sample: string[] }>;
  suggestion: { subjectRow: number; subjectType: string } | null;
  items: Array<{ name: string; api: string }>;
};
export type SheetMeta = {
  name: string;
  headers: string[];
  rowCount: number;
  sample: string[][];
  detected: Detected | null;
  wide?: WideDetected | null;
  blocks?: BlockDetected | null;
};
export type SheetConfig = { include: boolean; accessType: string; subjectType: SubjectType | 'column' | ''; mapping: Record<string, string> };

export const SELECT = 'mt-1 w-full rounded-md border border-slate-300 px-2 py-2 text-sm';

export function initialConfig(s: SheetMeta): SheetConfig {
  if (!s.detected) return { include: false, accessType: '', subjectType: '', mapping: {} };
  return { include: true, accessType: s.detected.accessType, subjectType: s.detected.subjectType ?? '', mapping: { ...s.detected.mapping } };
}

export function configProblems(s: SheetMeta, c: SheetConfig) {
  const def = accessTypeDef(c.accessType);
  if (!def) return ['Choose what this sheet lists'];
  return mappingProblems(def, c, s.headers);
}

/** Column mapping for one row-per-item sheet: access type, subject type, and a header per field. */
export function LongMapping({ sheet, config, onChange }: { sheet: SheetMeta; config: SheetConfig; onChange: (c: SheetConfig) => void }) {
  const def = accessTypeDef(config.accessType);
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
                <select aria-label={`${sheet.name}: ${f.label}`} className={SELECT} value={config.mapping[f.id] ?? ''} onChange={(e) => setField(f.id, e.target.value)}>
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
    </>
  );
}

export function ProblemList({ problems, ready = 'Ready to check.' }: { problems: string[]; ready?: string }) {
  return problems.length ? (
    <ul className="list-disc space-y-0.5 pl-5 text-xs text-amber-800">
      {problems.map((p) => (
        <li key={p}>{p}</li>
      ))}
    </ul>
  ) : (
    <p className="text-xs text-emerald-700">{ready}</p>
  );
}

/** One sheet of an upload: include toggle, detected layout, mapping (or a custom body), problems, and a preview. */
export function SheetCard({
  sheet,
  include,
  onInclude,
  badge,
  problems,
  children,
}: {
  sheet: SheetMeta;
  include: boolean;
  onInclude: (v: boolean) => void;
  badge?: ReactNode;
  problems: string[];
  children: ReactNode;
}) {
  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-sm font-semibold">
          <input type="checkbox" aria-label={`Check sheet ${sheet.name}`} checked={include} onChange={(e) => onInclude(e.target.checked)} />
          {sheet.name}
          <span className="font-normal text-slate-500">{sheet.rowCount.toLocaleString()} rows</span>
        </label>
        {badge ??
          (sheet.detected ? (
            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-800 ring-1 ring-blue-200">Detected: {sheet.detected.accessTypeLabel}</span>
          ) : (
            <span className="text-xs text-slate-500">This tab will not be updated until it is mapped.</span>
          ))}
      </div>
      {include ? (
        <>
          {children}
          <ProblemList problems={problems} />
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
