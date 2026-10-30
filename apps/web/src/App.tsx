import { useEffect, useState } from 'react';
import { NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { NAV_ITEMS } from '@spi/shared';
import { api, refreshSession, setCsrf } from './api';
import { Button, ErrorBanner } from './components';
import Home from './pages/Home';
import Extract from './pages/Extract';
import Results from './pages/Results';
import RunDetail from './pages/RunDetail';
import RunProgress from './pages/RunProgress';
import Environments from './pages/Environments';
import Personas from './pages/Personas';
import PersonaView from './pages/PersonaView';
import Comparisons from './pages/Comparisons';
import Validate from './pages/Validate';
import MatrixSync from './pages/MatrixSync';
import Schedules from './pages/Schedules';
import Dictionary from './pages/Dictionary';
import Audit from './pages/Audit';
import Settings from './pages/Settings';

export default function App() {
  const [ready, setReady] = useState(false);
  const [authed, setAuthed] = useState(false);
  const [setup, setSetup] = useState(false);
  const [fixture, setFixture] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);
  const [bootNonce, setBootNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const boot = async () => {
      try {
        const status = await api<{ setupRequired: boolean }>('/api/auth/status');
        if (cancelled) return;
        setSetup(status.setupRequired);
        setApiError(null);
        const ok = await refreshSession();
        if (cancelled) return;
        setAuthed(ok);
        try {
          const health = await api<{ fixture?: boolean }>('/api/health');
          if (!cancelled) setFixture(Boolean(health.fixture));
        } catch {
          /* health is optional */
        }
        setReady(true);
      } catch (err) {
        if (cancelled) return;
        setApiError(
          'The API is not reachable on port 4317. Start the app with npm run dev and wait until the server prints “SPI listening”.',
        );
        setReady(true);
        setAuthed(false);
        void err;
      }
    };
    void boot();
    return () => {
      cancelled = true;
    };
  }, [bootNonce]);

  useEffect(() => {
    if (!apiError) return;
    const timer = window.setInterval(() => setBootNonce((n) => n + 1), 3000);
    return () => window.clearInterval(timer);
  }, [apiError]);

  if (!ready) {
    return (
      <div className="flex min-h-full items-center justify-center bg-slate-50 p-8">
        <div className="text-center">
          <div className="text-sm font-semibold text-slate-900">Salesforce Permission Intelligence</div>
          <p className="mt-2 text-sm text-slate-600">Connecting to the local API…</p>
        </div>
      </div>
    );
  }
  if (apiError) {
    return (
      <div className="flex min-h-full items-center justify-center bg-slate-50 p-6">
        <div className="w-full max-w-lg rounded-lg border border-slate-200 bg-white p-6 shadow-sm">
          <h1 className="text-lg font-semibold text-slate-900">API is not running</h1>
          <p className="mt-2 text-sm text-slate-600">{apiError}</p>
          <p className="mt-2 text-sm text-slate-600">This page retries automatically. You can also retry now.</p>
          <div className="mt-4">
            <Button
              onClick={() => {
                setReady(false);
                setApiError(null);
                setBootNonce((n) => n + 1);
              }}
            >
              Retry connection
            </Button>
          </div>
        </div>
      </div>
    );
  }
  if (!authed) {
    return <Login setup={setup} onDone={() => { setAuthed(true); setSetup(false); }} />;
  }

  return (
    <div className="flex min-h-full">
      <aside className="hidden w-64 shrink-0 flex-col bg-slate-900 text-slate-100 md:flex">
        <div className="border-b border-slate-800 px-5 py-4">
          <div className="text-xs uppercase tracking-wider text-slate-400">Salesforce</div>
          <div className="text-sm font-semibold">Permission Intelligence</div>
        </div>
        <nav className="flex-1 space-y-0.5 p-3">
          {NAV_ITEMS.map((item) => (
            <NavLink
              key={item.id}
              to={item.to}
              end={item.to === '/'}
              className={({ isActive }) =>
                `block rounded-md px-3 py-2 text-sm ${isActive ? 'bg-blue-700 text-white' : 'text-slate-300 hover:bg-slate-800'}`
              }
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-slate-200 bg-white px-4 py-3">
          <div>
            <div className="text-sm font-semibold text-slate-900">Permission Intelligence Agent</div>
            <div className="text-xs text-slate-500">Read-only audit · local operator</div>
          </div>
          <div className="flex items-center gap-3 text-sm">
            {fixture ? (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">Test Fixture</span>
            ) : null}
            <HelpLink />
            <button
              className="text-slate-600 hover:text-slate-900"
              onClick={async () => {
                await api('/api/auth/logout', { method: 'POST' });
                window.location.reload();
              }}
            >
              Sign out
            </button>
          </div>
        </header>
        <MobileNav />
        <main className="flex-1 overflow-auto p-4 md:p-6">
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/extract" element={<Extract />} />
            <Route path="/results" element={<Results />} />
            <Route path="/results/:id" element={<RunDetail />} />
            <Route path="/runs/:id" element={<RunProgress />} />
            <Route path="/schedules" element={<Schedules />} />
            <Route path="/environments" element={<Environments />} />
            <Route path="/personas" element={<Personas />} />
            <Route path="/personas/:id" element={<PersonaView />} />
            <Route path="/comparisons" element={<Comparisons />} />
            <Route path="/validate" element={<Validate />} />
            <Route path="/matrix" element={<MatrixSync />} />
            <Route path="/dictionary" element={<Dictionary />} />
            <Route path="/audit" element={<Audit />} />
            <Route path="/settings" element={<Settings />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}

function MobileNav() {
  return (
    <nav className="flex gap-2 overflow-auto border-b border-slate-200 bg-white px-3 py-2 md:hidden">
      {NAV_ITEMS.map((item) => (
        <NavLink key={item.id} to={item.to} className="whitespace-nowrap rounded-md px-2 py-1 text-xs text-slate-700">
          {item.label}
        </NavLink>
      ))}
    </nav>
  );
}

function HelpLink() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="text-slate-600 hover:text-slate-900" onClick={() => setOpen(true)}>
        Help
      </button>
      {open ? (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-slate-900/40 p-4" onClick={() => setOpen(false)}>
          <div className="max-w-lg rounded-lg bg-white p-5 text-sm text-slate-700" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-lg font-semibold text-slate-900">Using this agent</h2>
            <ol className="mt-3 list-decimal space-y-2 pl-5">
              <li>Open Environment Settings and connect a Salesforce org with browser login, or import an existing CLI alias.</li>
              <li>Review proposed personas before treating them as approved business definitions.</li>
              <li>Start an extraction. Progress is live; you can leave the page without losing the run.</li>
              <li>Download workbooks only after files are marked verified.</li>
            </ol>
            <p className="mt-3">All Salesforce operations are read-only. The Salesforce DX MCP server reaches end of life on 2 November 2026.</p>
            <div className="mt-4 text-right">
              <Button onClick={() => setOpen(false)}>Close</Button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function Login({ setup, onDone }: { setup: boolean; onDone: () => void }) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const loc = useLocation();
  const nav = useNavigate();

  return (
    <div className="flex min-h-full items-center justify-center bg-slate-100 p-4">
      <form
        className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-6 shadow-sm"
        onSubmit={async (e) => {
          e.preventDefault();
          setError(null);
          try {
            const path = setup ? '/api/auth/setup' : '/api/auth/login';
            const body = setup ? { password, confirmPassword: confirm } : { password };
            const res = await api<{ csrfToken: string }>(path, { method: 'POST', body: JSON.stringify(body) });
            setCsrf(res.csrfToken);
            onDone();
            if (loc.pathname === '/login') nav('/');
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          }
        }}
      >
        <h1 className="text-xl font-semibold">{setup ? 'Create local operator password' : 'Sign in'}</h1>
        <p className="mt-2 text-sm text-slate-600">
          Sign in with the operator password. Salesforce access stays read-only.
        </p>
        <ErrorBanner error={error} />
        <label className="mt-4 block text-sm font-medium" htmlFor="password">
          Password
        </label>
        <input id="password" className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        {setup ? (
          <>
            <label className="mt-3 block text-sm font-medium" htmlFor="confirm">
              Confirm password
            </label>
            <input id="confirm" className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          </>
        ) : null}
        <div className="mt-4">
          <Button type="submit">{setup ? 'Create password' : 'Sign in'}</Button>
        </div>
      </form>
    </div>
  );
}
