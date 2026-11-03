import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Sparkles } from 'lucide-react';

export function IconBadge({
  children,
  tone = 'indigo',
}: {
  children: ReactNode;
  tone?: 'indigo' | 'magenta' | 'sky' | 'lime' | 'coral';
}) {
  const bg = {
    indigo: 'bg-indigo-100 text-indigo-600',
    magenta: 'bg-fuchsia-100 text-fuchsia-600',
    sky: 'bg-sky-100 text-sky-600',
    lime: 'bg-lime-100 text-lime-700',
    coral: 'bg-rose-100 text-rose-500',
  }[tone];
  return (
    <span className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full shadow-sm ${bg}`}>
      {children}
    </span>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
  icon,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className="spi-page mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex items-start gap-3">
        {icon}
        <div>
          <h1 className="text-3xl font-extrabold tracking-tight text-indigo-950">{title}</h1>
          {subtitle ? <p className="mt-1 max-w-3xl text-sm font-medium text-indigo-900/70">{subtitle}</p> : null}
        </div>
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </div>
  );
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={`rounded-3xl border border-white/80 bg-white/80 p-5 shadow-lg shadow-indigo-200/50 backdrop-blur-sm ${className}`}
    >
      {children}
    </div>
  );
}

export function Button({
  children,
  onClick,
  type = 'button',
  variant = 'primary',
  disabled,
  to,
  'aria-label': ariaLabel,
}: {
  children: ReactNode;
  onClick?: () => void;
  type?: 'button' | 'submit';
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  disabled?: boolean;
  to?: string;
  'aria-label'?: string;
}) {
  const cls = {
    primary: 'bg-indigo-600 text-white shadow-md shadow-indigo-200 hover:bg-fuchsia-500',
    secondary: 'bg-white text-indigo-900 border border-indigo-200 hover:bg-indigo-50',
    danger: 'bg-rose-500 text-white shadow-md shadow-rose-200 hover:bg-rose-600',
    ghost: 'bg-transparent text-indigo-800 hover:bg-indigo-100',
  }[variant];
  const el = (
    <button
      type={type}
      disabled={disabled}
      onClick={onClick}
      aria-label={ariaLabel}
      className={`spi-pop inline-flex items-center justify-center rounded-full px-4 py-2 text-sm font-extrabold disabled:cursor-not-allowed disabled:opacity-50 ${cls}`}
    >
      {children}
    </button>
  );
  return to ? <Link to={to}>{el}</Link> : el;
}

export function StatusBadge({ value }: { value?: string | null }) {
  const v = value ?? 'Unknown';
  const color =
    /complete|connected|verified|success|approved/i.test(v)
      ? 'bg-lime-100 text-lime-800 ring-lime-300'
      : /fail|error|disconnect|reject/i.test(v)
        ? 'bg-rose-100 text-rose-800 ring-rose-300'
        : /partial|warn|proposed|queued|running|cancelling/i.test(v)
          ? 'bg-amber-100 text-amber-900 ring-amber-300'
          : 'bg-indigo-100 text-indigo-800 ring-indigo-200';
  return <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-extrabold ring-1 ring-inset ${color}`}>{v}</span>;
}

export function EmptyState({
  title,
  body,
  action,
  icon,
}: {
  title: string;
  body: string;
  action?: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <Card className="spi-page text-center">
      <div className="mx-auto mb-3 flex h-16 w-16 items-center justify-center rounded-full bg-gradient-to-br from-fuchsia-400 to-sky-400 text-indigo-950 shadow-lg">
        {icon ?? <Sparkles className="h-8 w-8" />}
      </div>
      <h2 className="text-xl font-extrabold text-indigo-950">{title}</h2>
      <p className="mx-auto mt-2 max-w-xl text-sm font-medium text-indigo-900/70">{body}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </Card>
  );
}

export function ErrorBanner({ error }: { error?: Error | string | null }) {
  if (!error) return null;
  return (
    <div className="mb-4 rounded-2xl border border-rose-200 bg-rose-50 px-3 py-2 text-sm font-medium text-rose-800">
      {typeof error === 'string' ? error : error.message}
    </div>
  );
}

export function WarningBanner({ message }: { message?: string | null }) {
  if (!message) return null;
  return (
    <div role="status" className="rounded-2xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-medium text-amber-900">
      {message}
    </div>
  );
}

export function Metric({ label, value }: { label: string; value: ReactNode }) {
  return (
    <Card className="spi-pop">
      <div className="text-xs font-extrabold uppercase tracking-wide text-fuchsia-600">{label}</div>
      <div className="mt-1 text-2xl font-extrabold text-indigo-950">{value ?? '—'}</div>
    </Card>
  );
}

export function Table({ headers, rows }: { headers: string[]; rows: Array<Array<ReactNode>> }) {
  return (
    <div className="overflow-auto rounded-3xl border border-white/80 bg-white/80 shadow-lg shadow-indigo-200/40">
      <table className="spi-table">
        <thead>
          <tr>
            {headers.map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={headers.length} className="py-8 text-center text-indigo-400">
                Nothing here yet
              </td>
            </tr>
          ) : (
            rows.map((row, i) => (
              <tr key={i}>
                {row.map((cell, j) => (
                  <td key={j}>{cell}</td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
