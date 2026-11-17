import { useEffect, useState, type ComponentType } from 'react';
import { NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { NAV_GROUPS, NAV_ITEMS } from '@spi/shared';
import {
  BookOpen,
  Clock,
  FolderOpen,
  GitCompare,
  Home as HomeIcon,
  Plug,
  ScrollText,
  Settings as SettingsIcon,
  Sparkles,
  Table2,
  Users,
  Download,
} from 'lucide-react';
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

const NAV_ICONS: Record<string, ComponentType<{ className?: string }>> = {
  home: HomeIcon,
  environments: Plug,
  new: Download,
  results: FolderOpen,
  schedules: Clock,
  validate: Table2,
  matrix: Sparkles,
  personas: Users,
  comparisons: GitCompare,
  dictionary: BookOpen,
  audit: ScrollText,
  settings: SettingsIcon,
};

type AuthUser = { id: string; email: string; name: string };
type AuthStatus = {
  passwordRequired: boolean;
  setupRequired: boolean;
  authenticated: boolean;
  accountsRequired?: boolean;
  hasUsers?: boolean;
  user?: AuthUser | null;
  csrfToken?: string;
};

export default function App() {
  const [ready, setReady] = useState(false);
  const [authed, setAuthed] = useState(false);
  const [setup, setSetup] = useState(false);
  const [passwordRequired, setPasswordRequired] = useState(false);
  const [accountsRequired, setAccountsRequired] = useState(false);
  const [hasUsers, setHasUsers] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [fixture, setFixture] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);
  const [bootNonce, setBootNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const boot = async () => {
      try {
        const status = await api<AuthStatus>('/api/auth/status');
        if (cancelled) return;
        setPasswordRequired(Boolean(status.passwordRequired));
        setAccountsRequired(Boolean(status.accountsRequired));
        setHasUsers(Boolean(status.hasUsers));
        setUser(status.user ?? null);
        setSetup(status.setupRequired);
        if (status.csrfToken) setCsrf(status.csrfToken);
        setApiError(null);
        const ok = status.authenticated || (await refreshSession());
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
      <BootScreen>
        <div className="text-sm font-extrabold text-indigo-950">Permission Intelligence</div>
        <p className="mt-2 text-sm font-medium text-indigo-800/70">Waking up the playground…</p>
      </BootScreen>
    );
  }
  if (apiError) {
    return (
      <BootScreen>
        <div className="relative z-10 w-full max-w-lg rounded-3xl border border-white/80 bg-white/85 p-6 shadow-xl">
          <h1 className="text-lg font-extrabold text-indigo-950">API is not running</h1>
          <p className="mt-2 text-sm text-indigo-800/80">{apiError}</p>
          <p className="mt-2 text-sm text-indigo-800/80">This page retries automatically. You can also retry now.</p>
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
      </BootScreen>
    );
  }
  if (!authed) {
    return (
      <Login
        setup={setup}
        accounts={accountsRequired}
        hasUsers={hasUsers}
        onDone={(next) => {
          setAuthed(true);
          setSetup(false);
          if (next) setUser(next);
        }}
      />
    );
  }

  return (
    <div className="relative flex min-h-full">
      <FunBlobs />
      <aside className="relative z-10 hidden w-72 shrink-0 flex-col bg-indigo-950 text-white md:flex">
        <div className="border-b border-white/10 px-5 py-5">
          <div className="flex items-center gap-3">
            <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-fuchsia-400 to-sky-400 text-indigo-950 shadow-lg">
              <Sparkles className="h-6 w-6" />
            </span>
            <div>
              <div className="text-[11px] font-extrabold uppercase tracking-widest text-sky-300">Salesforce</div>
              <div className="text-base font-extrabold leading-tight">Permission Intelligence</div>
            </div>
          </div>
        </div>
        <nav className="flex-1 space-y-4 overflow-auto p-3">
          {NAV_GROUPS.map((group) => (
            <div key={group}>
              <div className="px-3 pb-1 text-[11px] font-extrabold uppercase tracking-widest text-fuchsia-300">{group}</div>
              {NAV_ITEMS.filter((item) => item.group === group).map((item, i) => {
                const Icon = NAV_ICONS[item.id];
                return (
                  <NavLink
                    key={item.id}
                    to={item.to}
                    end={item.to === '/'}
                    style={{ animationDelay: `${i * 40}ms` }}
                    className={({ isActive }) =>
                      `spi-nav-item spi-pop mt-0.5 flex items-center gap-2 rounded-2xl px-3 py-2 text-sm font-bold ${
                        isActive ? 'bg-gradient-to-r from-fuchsia-500 to-indigo-500 text-white shadow-lg' : 'text-indigo-100 hover:bg-white/10'
                      }`
                    }
                  >
                    {({ isActive }) => (
                      <>
                        {Icon ? <Icon className={`h-4 w-4 ${isActive ? 'spi-active-dot' : ''}`} /> : null}
                        <span>{item.label}</span>
                      </>
                    )}
                  </NavLink>
                );
              })}
            </div>
          ))}
        </nav>
      </aside>
      <div className="relative z-10 flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-white/60 bg-white/70 px-4 py-3 backdrop-blur-md">
          <div>
            <div className="text-sm font-extrabold text-indigo-950">Start here, then follow the list</div>
            <div className="text-xs font-medium text-indigo-700/70">Read-only · never changes Salesforce</div>
          </div>
          <div className="flex items-center gap-3 text-sm">
            {fixture ? (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-extrabold text-amber-800">Test Fixture</span>
            ) : null}
            <HelpLink />
            {user ? <span className="hidden text-xs font-bold text-indigo-800 sm:inline">{user.name}</span> : null}
            {passwordRequired || accountsRequired || user ? (
              <button
                className="font-bold text-indigo-700 hover:text-fuchsia-600"
                onClick={async () => {
                  await api('/api/auth/logout', { method: 'POST' });
                  window.location.reload();
                }}
              >
                Sign out
              </button>
            ) : null}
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

function FunBlobs() {
  return (
    <div className="spi-blobs" aria-hidden="true">
      <div className="spi-blob spi-blob-indigo" />
      <div className="spi-blob spi-blob-magenta" />
      <div className="spi-blob spi-blob-sky" />
      <div className="spi-blob spi-blob-lime" />
    </div>
  );
}

function BootScreen({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative flex min-h-full items-center justify-center p-8">
      <FunBlobs />
      <div className="relative z-10 text-center">{children}</div>
    </div>
  );
}

function MobileNav() {
  return (
    <nav className="relative z-10 flex gap-2 overflow-auto border-b border-white/60 bg-white/80 px-3 py-2 md:hidden">
      {NAV_ITEMS.map((item) => (
        <NavLink
          key={item.id}
          to={item.to}
          className={({ isActive }) =>
            `whitespace-nowrap rounded-full px-3 py-1 text-xs font-extrabold ${
              isActive ? 'bg-indigo-600 text-white' : 'bg-indigo-50 text-indigo-800'
            }`
          }
        >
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
      <button className="font-extrabold text-indigo-700 hover:text-fuchsia-600" onClick={() => setOpen(true)}>
        Help
      </button>
      {open ? (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-indigo-950/40 p-4" onClick={() => setOpen(false)}>
          <div className="max-w-lg rounded-3xl bg-white p-6 text-sm text-indigo-900 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-lg font-extrabold text-indigo-950">How to use this</h2>
            <ol className="mt-3 list-decimal space-y-2 pl-5 font-medium">
              <li>Connect Salesforce and sign in. This app only reads.</li>
              <li>Pull permissions for the users, profiles, or job roles you care about.</li>
              <li>Check a spreadsheet, or update your matrix in the same file.</li>
              <li>Download files after the run is marked verified. Salesforce is never changed.</li>
            </ol>
            <div className="mt-4 text-right">
              <Button onClick={() => setOpen(false)}>Close</Button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function Login({
  setup,
  accounts,
  hasUsers,
  onDone,
}: {
  setup: boolean;
  accounts: boolean;
  hasUsers: boolean;
  onDone: (user?: AuthUser | null) => void;
}) {
  const [mode, setMode] = useState<'signin' | 'register'>(hasUsers ? 'signin' : 'register');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const loc = useLocation();
  const nav = useNavigate();

  if (!accounts) {
    return (
      <div className="relative flex min-h-full items-center justify-center p-4">
        <FunBlobs />
        <form
          className="relative z-10 w-full max-w-md rounded-3xl border border-white/80 bg-white/90 p-6 shadow-xl"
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
          <h1 className="text-xl font-extrabold">{setup ? 'Choose a lock for this site' : 'Unlock this site'}</h1>
          <p className="mt-2 text-sm font-medium text-indigo-800/70">This lock is only for the hosted site. Salesforce access stays read-only.</p>
          <ErrorBanner error={error} />
          <label className="mt-4 block text-sm font-extrabold" htmlFor="password">
            Password
          </label>
          <input id="password" className="mt-1 w-full rounded-2xl border border-indigo-200 px-3 py-2" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          {setup ? (
            <>
              <label className="mt-3 block text-sm font-extrabold" htmlFor="confirm">
                Confirm password
              </label>
              <input id="confirm" className="mt-1 w-full rounded-2xl border border-indigo-200 px-3 py-2" type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
            </>
          ) : null}
          <div className="mt-4">
            <Button type="submit">{setup ? 'Save password' : 'Unlock'}</Button>
          </div>
        </form>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-full items-center justify-center p-4">
      <FunBlobs />
      <form
        className="relative z-10 w-full max-w-md rounded-3xl border border-white/80 bg-white/90 p-6 shadow-xl"
        onSubmit={async (e) => {
          e.preventDefault();
          setError(null);
          try {
            const path = mode === 'register' ? '/api/auth/register' : '/api/auth/login';
            const body = mode === 'register' ? { email, name, password } : { email, password };
            const res = await api<{ csrfToken: string; user?: AuthUser }>(path, { method: 'POST', body: JSON.stringify(body) });
            setCsrf(res.csrfToken);
            onDone(res.user ?? null);
            if (loc.pathname === '/login') nav('/');
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          }
        }}
      >
        <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-fuchsia-400 to-sky-400 text-indigo-950 shadow-lg">
          <Sparkles className="h-6 w-6" />
        </div>
        <h1 className="mt-4 text-xl font-extrabold">{mode === 'register' ? 'Create your account' : 'Sign in'}</h1>
        <p className="mt-2 text-sm font-medium text-indigo-800/70">
          Pulls, matrices, and org connections stay on this account. Salesforce is still read-only.
        </p>
        <ErrorBanner error={error} />
        <label className="mt-4 block text-sm font-extrabold" htmlFor="email">
          Email
        </label>
        <input id="email" className="mt-1 w-full rounded-2xl border border-indigo-200 px-3 py-2" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
        {mode === 'register' ? (
          <>
            <label className="mt-3 block text-sm font-extrabold" htmlFor="name">
              Name
            </label>
            <input id="name" className="mt-1 w-full rounded-2xl border border-indigo-200 px-3 py-2" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
          </>
        ) : null}
        <label className="mt-3 block text-sm font-extrabold" htmlFor="password">
          Password
        </label>
        <input id="password" className="mt-1 w-full rounded-2xl border border-indigo-200 px-3 py-2" type="password" autoComplete={mode === 'register' ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} />
        <div className="mt-4">
          <Button type="submit">{mode === 'register' ? 'Create account' : 'Sign in'}</Button>
        </div>
        <p className="mt-4 text-sm font-medium text-indigo-800/80">
          {mode === 'register' ? (
            <>
              Already have an account?{' '}
              <button type="button" className="font-extrabold text-indigo-700" onClick={() => setMode('signin')}>
                Sign in
              </button>
            </>
          ) : (
            <>
              New here?{' '}
              <button type="button" className="font-extrabold text-indigo-700" onClick={() => setMode('register')}>
                Create an account
              </button>
            </>
          )}
        </p>
      </form>
    </div>
  );
}
