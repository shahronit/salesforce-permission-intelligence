import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BLOCK_SUBJECT_TYPES,
  ORG_MATRIX_TABS,
  SUBJECT_TYPES,
  WIDE_ACCESS_TYPES,
  accessTypeDef,
  filterSubjectsToPersona,
  guessMapping,
  personaNameFromRun,
  personaScopeMessage,
  sheetOrgMismatch,
  type AppScope,
  type BlockSubjectType,
  type MatrixSheetConfig,
  type OrgMatrixTabId,
  type SheetOrgHint,
  type SubjectType,
} from '@spi/shared';
import { api, apiUpload } from '../api';
import { Sparkles } from 'lucide-react';
import { Button, Card, ErrorBanner, IconBadge, PageHeader, StatusBadge, Table, WarningBanner } from '../components';
import { LongMapping, ProblemList, SELECT, configProblems, initialConfig, type SheetConfig, type SheetMeta } from '../sheetMapping';
import { DownloadLink } from './RunFiles';
import type { AppScopePreview, AppSummary } from './ScopePicker';

const INPUT = 'mt-1 w-full rounded-md border border-slate-300 px-2 py-2 text-sm';

type LastTest = { ok: boolean; message: string; at: string } | null;
type Integrations = {
  jira: {
    configured: boolean;
    baseUrl?: string;
    authType?: 'cloud' | 'pat';
    email?: string;
    pollMinutes?: number;
    tokenHint?: string | null;
    lastTest?: LastTest;
    lastPoll: { at: string; found: number; queued: number; errors: string[] } | null;
  };
  google: {
    configured: boolean;
    oauthClient: boolean;
    mode?: 'user' | 'service_account';
    clientEmail?: string;
    account?: string | null;
    quotaProject?: string | null;
    via?: 'gcloud' | 'file';
    lastTest?: LastTest;
  };
  microsoft: { configured: boolean; tenantId?: string; clientId?: string; secretHint?: string | null; lastTest?: LastTest };
};

type Preview = {
  sourceKind: 'google' | 'sharepoint' | 'upload_xlsx' | 'upload_csv';
  sourceRef: string;
  title: string;
  sheets: SheetMeta[];
  sheetOrg?: SheetOrgHint;
};
type WideConfig = { accessType: string; subjectType: SubjectType | ''; itemColumn: string; objectColumn: string; subjectColumns: string[]; subjectsAsRows?: boolean };
type BlockConfig = { subjectType: BlockSubjectType | ''; subjectRow: number; addMissingRows: boolean };
type TabKind = (typeof TAB_KIND_OPTIONS)[number]['id'];
type TabConfig = { kind: TabKind | ''; layout: 'long' | 'wide' | 'blocks'; long: SheetConfig; wide: WideConfig; blocks: BlockConfig };

const TAB_KIND_OPTIONS = [
  { id: 'object_level_access', label: 'Object level access' },
  { id: 'personas', label: 'Personas' },
  { id: 'record_types', label: 'Record type permissions' },
  { id: 'field_permissions', label: 'Field-level security' },
  { id: 'system_permissions', label: 'System permissions' },
  { id: 'tab_settings', label: 'Tab visibility' },
  { id: 'setup_access', label: 'Apex, Visualforce, and app access' },
  { id: 'assignments', label: 'Permission set assignments' },
  { id: 'public_groups', label: 'Public group membership' },
  { id: 'user_role', label: 'Roles' },
  { id: 'user_profile', label: 'Profile assignment' },
] as const;

function tabKindLabel(kind: TabKind | '') {
  return TAB_KIND_OPTIONS.find((k) => k.id === kind)?.label ?? 'Not mapped yet';
}

function accessForKind(kind: TabKind) {
  return kind === 'object_level_access' || kind === 'personas' ? 'object_permissions' : kind;
}

function guessKind(s: SheetMeta): TabKind | '' {
  if (s.blocks) {
    const fromLabel = s.blocks.suggestion?.subjectType ?? s.blocks.labelRows.find((l) => l.subjectType)?.subjectType;
    return fromLabel === 'persona' ? 'personas' : 'object_level_access';
  }
  const access = s.detected?.accessType || s.wide?.accessType;
  if (s.wide?.subjectsAsRows && /persona/i.test(s.wide.itemColumn)) return 'personas';
  if (access === 'object_permissions') return 'object_level_access';
  if (access && TAB_KIND_OPTIONS.some((k) => k.id === access)) return access as TabKind;
  return '';
}

function wholeMatrixSubjects(s: SheetMeta, itemColumn: string, objectColumn: string) {
  const detected = s.wide?.subjectColumns ?? [];
  if (detected.length) return detected;
  return s.headers.filter((h) => h && h !== itemColumn && h !== objectColumn);
}

function applyKind(s: SheetMeta, prev: TabConfig, kind: TabKind): TabConfig {
  const persona = kind === 'personas';
  const objectish = kind === 'object_level_access' || persona;
  const accessType = accessForKind(kind);
  const subjectType: SubjectType = persona ? 'persona' : prev.wide.subjectType || (prev.long.subjectType !== 'column' ? prev.long.subjectType : '') || 'profile';
  const blockType: BlockSubjectType = persona ? 'persona' : prev.blocks.subjectType || 'profile';
  if (objectish && s.blocks && !s.wide?.subjectsAsRows) {
    return { ...prev, kind, layout: 'blocks', blocks: { ...prev.blocks, subjectType: blockType } };
  }
  if ((WIDE_ACCESS_TYPES as readonly string[]).includes(accessType) && (s.wide || (objectish && s.headers.length > 1))) {
    const itemColumn = s.wide?.itemColumn || prev.wide.itemColumn || s.headers[0] || '';
    const objectColumn = s.wide?.objectColumn || prev.wide.objectColumn || '';
    return {
      ...prev,
      kind,
      layout: 'wide',
      wide: {
        accessType,
        subjectType: s.wide?.subjectsAsRows && persona ? 'persona' : subjectType,
        itemColumn,
        objectColumn,
        subjectColumns: wholeMatrixSubjects(s, itemColumn, objectColumn),
        subjectsAsRows: s.wide?.subjectsAsRows,
      },
    };
  }
  const def = accessTypeDef(accessType);
  return {
    ...prev,
    kind,
    layout: 'long',
    long: {
      include: true,
      accessType,
      subjectType: persona ? 'persona' : s.detected?.subjectType ?? subjectType,
      mapping: def ? guessMapping(def, s.headers) : {},
    },
  };
}

export function sheetMappable(s: SheetMeta) {
  return Boolean(s.detected || s.wide || s.blocks);
}

function tabKind(s: SheetMeta, t?: TabConfig) {
  if (t?.kind) return tabKindLabel(t.kind);
  if (s.blocks) return 'Object level access';
  if (s.detected) return s.detected.accessTypeLabel;
  if (s.wide) return `${accessTypeDef(s.wide.accessType)?.label ?? 'Access'} matrix`;
  return 'Not mapped yet';
}

function PersonaScopeNote({ persona }: { persona: string | null }) {
  if (!persona) return null;
  return <p className="rounded-md bg-blue-50 px-3 py-2 text-sm text-slate-800">{personaScopeMessage(persona)}</p>;
}

function matrixSubjectsLine(s: SheetMeta, t: TabConfig, persona: string | null) {
  if (t.layout === 'wide') {
    const cols = t.wide.subjectColumns;
    const scoped = filterSubjectsToPersona(cols, persona, t.wide.subjectType);
    if (persona && scoped.keep.length && scoped.skipped.length) {
      return `Checking only ${scoped.keep.join(', ')} (persona ${persona}). Left unchanged: ${scoped.skipped.join(', ')}.`;
    }
    if (persona && scoped.personaMissing) {
      return `"${persona}" was not found on this tab. Other persona columns will be left unchanged.`;
    }
    if (t.wide.subjectsAsRows) {
      return `Reading the whole matrix: each row is a ${t.wide.subjectType || 'subject'}, columns are objects (${cols.slice(0, 8).join(', ')}${cols.length > 8 ? '…' : ''}).`;
    }
    return `Reading the whole matrix: ${cols.join(', ') || 'no subject columns found'}.`;
  }
  if (t.layout === 'blocks') {
    const samples = s.blocks?.labelRows.find((l) => l.row === t.blocks.subjectRow)?.sample ?? [];
    const scoped = filterSubjectsToPersona(samples, persona, t.blocks.subjectType);
    if (persona && scoped.keep.length && scoped.skipped.length) {
      return `Checking only the ${scoped.keep.join(', ')} block(s) (persona ${persona}). Left unchanged: ${scoped.skipped.join(', ')}.`;
    }
    if (persona && scoped.personaMissing && samples.length) {
      return `"${persona}" was not found on this tab. Other persona blocks will be left unchanged.`;
    }
    return `Reading the whole matrix: ${s.blocks?.blockCount ?? 0} subject block(s).`;
  }
  return null;
}

type LinkView = {
  id: string;
  name: string;
  sourceKind: Preview['sourceKind'];
  sourceRef: string | null;
  sourceTitle: string | null;
  environmentId: string;
  environmentAlias: string | null;
  environmentLabel: string | null;
  scopeFromRunId: string | null;
  scopeSummary: string;
  app: AppScope | null;
  addMissingRows: boolean;
  addMissingTabs: OrgMatrixTabId[];
  sheets: MatrixSheetConfig[];
  jiraJql: string;
  triggerStatus: string;
  allowedMovers: string[];
  commentOnTicket: boolean;
  enabled: boolean;
  lastSyncedAt: string | null;
  orgWarning: string | null;
};

type SyncView = {
  id: string;
  link_id: string;
  link_name: string | null;
  source_kind: string | null;
  trigger: 'jira' | 'manual';
  ticket_key: string;
  ticket_summary: string | null;
  moved_by: string | null;
  transitioned_at: string;
  run_id: string | null;
  run_name: string | null;
  validation_id: string | null;
  status: string;
  stage: string | null;
  error: string | null;
  created_at: string;
  output: {
    tabs: string[];
    url: string | null;
    filename: string | null;
    changed: number;
    added: number;
    unchecked: number;
    comment: string | null;
    orgWarning?: string | null;
  } | null;
};

type RunRow = { id: string; name: string | null; status: string; environment_id?: string; environment_alias: string | null; started_at: string | null; created_at: string };
type Env = { id: string; alias: string; label: string; org_name: string | null; verified_org_id?: string | null };

const SOURCE_LABEL: Record<Preview['sourceKind'], string> = {
  google: 'Google Sheet',
  sharepoint: 'SharePoint / OneDrive',
  upload_xlsx: 'Uploaded Excel',
  upload_csv: 'Uploaded CSV',
};
const ACTIVE = new Set(['Queued', 'Extracting', 'Comparing', 'Writing']);

function when(iso: string | null | undefined) {
  return iso ? new Date(iso).toLocaleString() : '—';
}

function TestLine({ test }: { test?: LastTest }) {
  if (!test) return null;
  return (
    <p className={`text-xs ${test.ok ? 'text-emerald-700' : 'text-red-700'}`}>
      {test.ok ? 'Connected' : 'Failed'} · {when(test.at)}: {test.message}
    </p>
  );
}

function useIntegrationActions(kind: 'jira' | 'google' | 'microsoft') {
  const qc = useQueryClient();
  const done = () => void qc.invalidateQueries({ queryKey: ['integrations'] });
  const save = useMutation({ mutationFn: (body: unknown) => api(`/api/integrations/${kind}`, { method: 'PUT', body: JSON.stringify(body) }), onSuccess: done });
  const test = useMutation({ mutationFn: () => api<{ message: string }>(`/api/integrations/${kind}/test`, { method: 'POST' }), onSettled: done });
  const remove = useMutation({ mutationFn: () => api(`/api/integrations/${kind}`, { method: 'DELETE' }), onSuccess: done });
  return { save, test, remove };
}

function JiraCard({ cfg }: { cfg: Integrations['jira'] }) {
  const qc = useQueryClient();
  const { save, test, remove } = useIntegrationActions('jira');
  const [baseUrl, setBaseUrl] = useState(cfg.baseUrl ?? '');
  const [authType, setAuthType] = useState<'cloud' | 'pat'>(cfg.authType ?? 'cloud');
  const [email, setEmail] = useState(cfg.email ?? '');
  const [token, setToken] = useState('');
  const [poll, setPoll] = useState(cfg.pollMinutes ?? 5);
  const pollNow = useMutation({
    mutationFn: () => api<{ found: number; queued: string[]; errors: string[] }>('/api/matrix/poll-now', { method: 'POST' }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['integrations'] });
      void qc.invalidateQueries({ queryKey: ['matrix-syncs'] });
    },
  });
  return (
    <Card className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">Jira</h3>
        <StatusBadge value={cfg.configured ? 'Connected' : 'Not connected'} />
      </div>
      <p className="text-xs text-slate-600">
        The app checks Jira every few minutes for tickets moved to the trigger status of each link. It only reads tickets, unless a link asks for a comment.
      </p>
      <div className="grid gap-3 md:grid-cols-2">
        <label className="text-sm">
          Jira site address
          <input aria-label="Jira site address" className={INPUT} placeholder="https://yourcompany.atlassian.net" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
        </label>
        <label className="text-sm">
          Sign-in type
          <select aria-label="Jira sign-in type" className={SELECT} value={authType} onChange={(e) => setAuthType(e.target.value as 'cloud' | 'pat')}>
            <option value="cloud">Jira Cloud: email and API token</option>
            <option value="pat">Jira Data Center: personal access token</option>
          </select>
        </label>
        {authType === 'cloud' ? (
          <label className="text-sm">
            Account email
            <input aria-label="Jira account email" className={INPUT} value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
        ) : null}
        <label className="text-sm">
          {authType === 'cloud' ? 'API token' : 'Personal access token'}
          <input
            aria-label="Jira token"
            type="password"
            autoComplete="new-password"
            className={INPUT}
            placeholder={cfg.tokenHint ? `Saved (${cfg.tokenHint}). Leave blank to keep it.` : ''}
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </label>
        <label className="text-sm">
          Check every (minutes)
          <input aria-label="Jira poll minutes" type="number" min={1} max={120} className={INPUT} value={poll} onChange={(e) => setPoll(Number(e.target.value) || 5)} />
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={save.isPending || !baseUrl}
          onClick={() => save.mutate({ baseUrl, authType, email, pollMinutes: poll, ...(token ? { token } : {}) }, { onSuccess: () => setToken('') })}
        >
          Save
        </Button>
        <Button variant="secondary" disabled={!cfg.configured || test.isPending} onClick={() => test.mutate()}>
          {test.isPending ? 'Testing…' : 'Test'}
        </Button>
        <Button variant="secondary" disabled={!cfg.configured || pollNow.isPending} onClick={() => pollNow.mutate()}>
          {pollNow.isPending ? 'Checking…' : 'Check Jira now'}
        </Button>
        {cfg.configured ? (
          <Button variant="ghost" onClick={() => remove.mutate()}>
            Remove
          </Button>
        ) : null}
      </div>
      <ErrorBanner error={(save.error ?? test.error ?? pollNow.error) as Error | null} />
      <TestLine test={cfg.lastTest} />
      {pollNow.data ? (
        <p className="text-xs text-slate-700">
          Found {pollNow.data.found} move(s), queued {pollNow.data.queued.length} sync(s).{pollNow.data.errors.length ? ` Problems: ${pollNow.data.errors.join('; ')}` : ''}
        </p>
      ) : cfg.lastPoll ? (
        <p className="text-xs text-slate-500">
          Last checked {when(cfg.lastPoll.at)}: {cfg.lastPoll.found} move(s), {cfg.lastPoll.queued} queued
          {cfg.lastPoll.errors.length ? `. Problems: ${cfg.lastPoll.errors.join('; ')}` : '.'}
        </p>
      ) : null}
    </Card>
  );
}

type GcloudLogin = {
  state: 'idle' | 'waiting' | 'completed' | 'failed';
  message: string | null;
  authUrl: string | null;
  startedAt: string | null;
  needsClient?: boolean;
};
type GcloudStatus = {
  allowed: boolean;
  version: string | null;
  savedLogin: boolean;
  command: string;
  setupUrls?: { sheetsApi: string; consent: string; desktopClient: string };
  login: GcloudLogin;
};

function GoogleCard({ cfg }: { cfg: Integrations['google'] }) {
  const qc = useQueryClient();
  const { save, test, remove } = useIntegrationActions('google');
  const keyInput = useRef<HTMLInputElement>(null);
  const clientInput = useRef<HTMLInputElement>(null);
  const [quota, setQuota] = useState(cfg.quotaProject ?? '');
  const [oauthClient, setOauthClient] = useState<{ name: string; json: string } | null>(null);
  const [refresh, setRefresh] = useState(false);
  const gcloud = useQuery({
    queryKey: ['gcloud', refresh],
    queryFn: () => api<GcloudStatus>(`/api/integrations/google/gcloud${refresh ? '?refresh=1' : ''}`),
    refetchInterval: (q) => (q.state.data?.login.state === 'waiting' ? 2000 : false),
  });
  const g = gcloud.data;
  const loginState = g?.login.state;
  useEffect(() => {
    if (loginState === 'completed' || loginState === 'failed') void qc.invalidateQueries({ queryKey: ['integrations'] });
  }, [loginState, qc]);
  const refreshAll = () => {
    void qc.invalidateQueries({ queryKey: ['gcloud'] });
    void qc.invalidateQueries({ queryKey: ['integrations'] });
  };
  const signIn = useMutation({
    mutationFn: (opts: { useExisting: boolean; oauthClientJson?: string }) =>
      api('/api/integrations/google/gcloud-login', {
        method: 'POST',
        body: JSON.stringify({
          useExisting: opts.useExisting,
          quotaProject: quota.trim(),
          ...(opts.oauthClientJson ? { oauthClientJson: opts.oauthClientJson } : oauthClient ? { oauthClientJson: oauthClient.json } : {}),
        }),
      }),
    onSuccess: () => {
      setOauthClient(null);
      refreshAll();
    },
  });
  const hasClient = Boolean(cfg.oauthClient || oauthClient);
  const showClientSetup = Boolean(g?.login.needsClient || !hasClient);
  const cancel = useMutation({ mutationFn: () => api('/api/integrations/google/gcloud-login/cancel', { method: 'POST' }), onSuccess: refreshAll });
  const saveQuota = useMutation({
    mutationFn: () => api('/api/integrations/google', { method: 'PATCH', body: JSON.stringify({ quotaProject: quota.trim() }) }),
    onSuccess: refreshAll,
  });
  const removeClient = useMutation({ mutationFn: () => api('/api/integrations/google/oauth-client', { method: 'DELETE' }), onSuccess: refreshAll });
  const waiting = loginState === 'waiting';
  const user = cfg.configured && cfg.mode === 'user';

  return (
    <Card className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">Google Sheets</h3>
        <StatusBadge value={cfg.configured ? 'Connected' : 'Not connected'} />
      </div>
      {user ? (
        <p className="text-sm">
          Signed in as <strong>{cfg.account ?? 'your Google account'}</strong> ({cfg.via === 'file' ? 'credentials file' : 'gcloud'}). Matrix sheets you can edit can be
          linked; there is nothing to share.
        </p>
      ) : cfg.configured ? (
        <p className="text-sm">
          Service account. Share sheets with: <code className="rounded bg-slate-100 px-1">{cfg.clientEmail}</code>
        </p>
      ) : (
        <p className="text-xs text-slate-600">
          Each person signs in with their own Google account through the Google Cloud CLI (gcloud). New tabs are added as that person, so they need edit access to
          the matrix sheet.
        </p>
      )}

      {!g ? null : !g.allowed ? (
        <p className="text-xs text-slate-600">Signing in with gcloud only works when the app runs on your own computer. Upload a credentials file under Advanced.</p>
      ) : !g.version ? (
        <p className="text-xs text-amber-800">
          gcloud was not found on this computer.{' '}
          <a className="underline" href="https://cloud.google.com/sdk/docs/install" target="_blank" rel="noreferrer">
            Install the Google Cloud CLI
          </a>
          , then{' '}
          <button type="button" className="underline" onClick={() => (refresh ? void gcloud.refetch() : setRefresh(true))}>
            check again
          </button>
          .
        </p>
      ) : (
        <p className="text-xs text-slate-500">{g.version} found on this computer.</p>
      )}

      {showClientSetup && g?.allowed && g.version ? (
        <div className="space-y-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
          <p className="font-medium">Google blocks the Cloud SDK sign-in app from using Sheets. Sign in with your own Desktop OAuth client instead.</p>
          <ol className="list-decimal space-y-1 pl-4">
            <li>
              <a className="underline" href={g.setupUrls?.sheetsApi ?? 'https://console.cloud.google.com/apis/library/sheets.googleapis.com'} target="_blank" rel="noreferrer">
                Enable the Google Sheets API
              </a>{' '}
              on a Google Cloud project you own.
            </li>
            <li>
              <a className="underline" href={g.setupUrls?.consent ?? 'https://console.cloud.google.com/apis/credentials/consent'} target="_blank" rel="noreferrer">
                Open the OAuth consent screen
              </a>
              : user type External (or Internal for a Workspace org), app name Permission Intelligence, your email. Add your Google account as a test user.
            </li>
            <li>
              <a className="underline" href={g.setupUrls?.desktopClient ?? 'https://console.cloud.google.com/apis/credentials/oauthclient'} target="_blank" rel="noreferrer">
                Create an OAuth client
              </a>{' '}
              of type Desktop app, then download its JSON and upload it below. Sign-in starts as soon as the file is chosen.
            </li>
          </ol>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => clientInput.current?.click()}>
              Upload OAuth client (.json)
            </Button>
            {oauthClient ? <span>{oauthClient.name} will be used when you sign in.</span> : cfg.oauthClient ? <span>An OAuth client is saved. Sign in with Google.</span> : null}
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button disabled={!g?.allowed || !g.version || waiting || signIn.isPending || !hasClient} onClick={() => signIn.mutate({ useExisting: false })}>
          {waiting ? 'Waiting for sign-in…' : user ? 'Sign in again' : 'Sign in with Google'}
        </Button>
        {g?.savedLogin && !waiting ? (
          <Button variant="secondary" disabled={signIn.isPending} onClick={() => signIn.mutate({ useExisting: true })}>
            Use current gcloud login
          </Button>
        ) : null}
        <Button variant="secondary" disabled={!cfg.configured || test.isPending} onClick={() => test.mutate()}>
          {test.isPending ? 'Testing…' : 'Test'}
        </Button>
        {cfg.configured ? (
          <Button variant="ghost" onClick={() => remove.mutate()}>
            {user ? 'Sign out' : 'Remove'}
          </Button>
        ) : null}
      </div>

      {waiting ? (
        <div className="space-y-1 rounded-md border border-blue-200 bg-blue-50 p-2 text-sm text-blue-900">
          <p>{g?.login.message}</p>
          <p className="flex flex-wrap gap-3 text-xs">
            {g?.login.authUrl ? (
              <a className="underline" href={g.login.authUrl} target="_blank" rel="noreferrer">
                Open the Google sign-in page
              </a>
            ) : null}
            <button type="button" className="underline" onClick={() => cancel.mutate()}>
              Cancel sign-in
            </button>
          </p>
        </div>
      ) : g?.login.state === 'failed' && g.login.message ? (
        <p className="text-xs text-red-700">{g.login.message}</p>
      ) : g?.login.state === 'completed' && g.login.message ? (
        <p className="text-xs text-emerald-700">{g.login.message}</p>
      ) : null}

      <details className="text-sm">
        <summary className="cursor-pointer text-slate-700">Advanced</summary>
        <div className="mt-2 space-y-3">
          <label className="block text-xs">
            Quota project (optional)
            <span className="flex gap-2">
              <input aria-label="Google quota project" className={INPUT} placeholder="my-project-123" value={quota} onChange={(e) => setQuota(e.target.value)} />
              {user ? (
                <Button variant="secondary" disabled={saveQuota.isPending || quota.trim() === (cfg.quotaProject ?? '')} onClick={() => saveQuota.mutate()}>
                  Save
                </Button>
              ) : null}
            </span>
            <span className="text-slate-500">
              A Google Cloud project with the Google Sheets API enabled. Needed when Google says the Sheets API requires a quota project.
            </span>
          </label>
          <div className="space-y-1 text-xs">
            <p className="text-slate-600">
              The Desktop OAuth client is stored encrypted on this computer and used for every person who signs in here. Remove it only if you need to replace the
              file.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" onClick={() => clientInput.current?.click()}>
                Upload OAuth client (.json)
              </Button>
              <input
                ref={clientInput}
                type="file"
                aria-label="Google OAuth client file"
                accept=".json,application/json"
                className="hidden"
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (!f) return;
                  const json = await f.text();
                  setOauthClient({ name: f.name, json });
                  signIn.mutate({ useExisting: false, oauthClientJson: json });
                }}
              />
              {oauthClient ? <span>{oauthClient.name} will be used when you sign in.</span> : cfg.oauthClient ? <span>An OAuth client is saved.</span> : null}
              {cfg.oauthClient && !oauthClient ? (
                <Button variant="ghost" disabled={removeClient.isPending} onClick={() => removeClient.mutate()}>
                  Remove OAuth client
                </Button>
              ) : null}
            </div>
          </div>
          {g ? (
            <div className="space-y-1 text-xs">
              <p className="text-slate-600">Or run this yourself in a terminal, then click "Use current gcloud login":</p>
              <code className="block break-all rounded bg-slate-100 p-1">{g.command}</code>
            </div>
          ) : null}
          <div className="space-y-1 text-xs">
            <p className="text-slate-600">
              Or upload a credentials file: a service account key (then share sheets with its email), or a gcloud login file from another computer.
            </p>
            <Button variant="secondary" disabled={save.isPending} onClick={() => keyInput.current?.click()}>
              Upload key or credentials (.json)
            </Button>
            <input
              ref={keyInput}
              type="file"
              aria-label="Google credentials file"
              accept=".json,application/json"
              className="hidden"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) save.mutate({ serviceAccountJson: await f.text() });
              }}
            />
          </div>
        </div>
      </details>
      <ErrorBanner error={(signIn.error ?? save.error ?? test.error ?? cancel.error ?? saveQuota.error ?? removeClient.error) as Error | null} />
      <TestLine test={cfg.lastTest} />
    </Card>
  );
}

function MicrosoftCard({ cfg }: { cfg: Integrations['microsoft'] }) {
  const { save, test, remove } = useIntegrationActions('microsoft');
  const [tenantId, setTenant] = useState(cfg.tenantId ?? '');
  const [clientId, setClient] = useState(cfg.clientId ?? '');
  const [secret, setSecret] = useState('');
  return (
    <Card className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold">SharePoint and OneDrive</h3>
        <StatusBadge value={cfg.configured ? 'Connected' : 'Not connected'} />
      </div>
      <p className="text-xs text-slate-600">
        An Azure app registration with Microsoft Graph application permission Files.ReadWrite.All (or Sites.Selected for the matrix site), granted by an
        admin.
      </p>
      <div className="grid gap-3 md:grid-cols-3">
        <label className="text-sm">
          Tenant ID
          <input aria-label="Microsoft tenant ID" className={INPUT} value={tenantId} onChange={(e) => setTenant(e.target.value)} />
        </label>
        <label className="text-sm">
          Client (application) ID
          <input aria-label="Microsoft client ID" className={INPUT} value={clientId} onChange={(e) => setClient(e.target.value)} />
        </label>
        <label className="text-sm">
          Client secret
          <input
            aria-label="Microsoft client secret"
            type="password"
            autoComplete="new-password"
            className={INPUT}
            placeholder={cfg.secretHint ? `Saved (${cfg.secretHint})` : ''}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={save.isPending || !tenantId || !clientId}
          onClick={() => save.mutate({ tenantId, clientId, ...(secret ? { clientSecret: secret } : {}) }, { onSuccess: () => setSecret('') })}
        >
          Save
        </Button>
        <Button variant="secondary" disabled={!cfg.configured || test.isPending} onClick={() => test.mutate()}>
          {test.isPending ? 'Testing…' : 'Test'}
        </Button>
        {cfg.configured ? (
          <Button variant="ghost" onClick={() => remove.mutate()}>
            Remove
          </Button>
        ) : null}
      </div>
      <ErrorBanner error={(save.error ?? test.error) as Error | null} />
      <TestLine test={cfg.lastTest} />
    </Card>
  );
}

function suggestedBlockType(s: SheetMeta): BlockSubjectType {
  const raw = s.blocks?.suggestion?.subjectType ?? s.blocks?.labelRows.find((l) => l.subjectType)?.subjectType ?? 'profile';
  return (BLOCK_SUBJECT_TYPES as readonly string[]).includes(raw) ? (raw as BlockSubjectType) : 'profile';
}

function kindFromSaved(saved: MatrixSheetConfig, s: SheetMeta): TabKind | '' {
  const access = saved.layout === 'blocks' ? 'object_permissions' : saved.accessType;
  if (saved.layout === 'blocks' || access === 'object_permissions') {
    return saved.layout === 'blocks' && saved.subjectType === 'persona'
      ? 'personas'
      : saved.layout !== 'blocks' && saved.subjectType === 'persona'
        ? 'personas'
        : 'object_level_access';
  }
  if (TAB_KIND_OPTIONS.some((k) => k.id === access)) return access as TabKind;
  return guessKind(s);
}

function tabFromSaved(s: SheetMeta, saved?: MatrixSheetConfig): TabConfig {
  const base = initialTab(s);
  if (!saved) return base;
  const kind = kindFromSaved(saved, s);
  if (saved.layout === 'blocks') {
    return {
      ...base,
      kind: kind || 'object_level_access',
      layout: 'blocks',
      blocks: { subjectType: saved.subjectType, subjectRow: saved.subjectRow, addMissingRows: saved.addMissingRows ?? false },
    };
  }
  if (saved.layout === 'wide') {
    return {
      ...base,
      kind,
      layout: 'wide',
      wide: {
        accessType: saved.accessType,
        subjectType: saved.subjectType,
        itemColumn: saved.itemColumn,
        objectColumn: saved.objectColumn ?? '',
        subjectColumns: saved.subjectColumns,
        subjectsAsRows: saved.subjectsAsRows,
      },
    };
  }
  return {
    ...base,
    kind,
    layout: 'long',
    long: { include: saved.include, accessType: saved.accessType, subjectType: saved.subjectType, mapping: saved.mapping },
  };
}

function initialTab(s: SheetMeta): TabConfig {
  const long = initialConfig(s);
  const w = s.wide;
  const itemColumn = w?.itemColumn ?? '';
  const objectColumn = w?.objectColumn ?? '';
  const wide: WideConfig = {
    accessType: w?.accessType ?? '',
    subjectType: w?.subjectsAsRows ? 'persona' : 'profile',
    itemColumn,
    objectColumn,
    subjectColumns: wholeMatrixSubjects(s, itemColumn, objectColumn),
    subjectsAsRows: w?.subjectsAsRows,
  };
  const blocks: BlockConfig = {
    subjectType: suggestedBlockType(s),
    subjectRow: s.blocks?.suggestion?.subjectRow ?? s.blocks?.labelRows[0]?.row ?? 1,
    addMissingRows: false,
  };
  const base: TabConfig = { kind: guessKind(s), layout: 'long', long, wide, blocks };
  const kind = base.kind;
  if (kind) return applyKind(s, base, kind);
  if (s.blocks) return { ...base, layout: 'blocks' };
  if (!s.detected && w) return { ...base, layout: 'wide' };
  return base;
}

export function wideProblems(s: SheetMeta, w: WideConfig) {
  const problems: string[] = [];
  const def = accessTypeDef(w.accessType);
  if (!def) return ['Choose what the matrix lists'];
  if (!w.itemColumn) problems.push('Choose the column that names each item');
  if (!w.subjectColumns.length) problems.push('Choose at least one subject column');
  if (w.subjectColumns.includes(w.itemColumn) || (w.objectColumn && w.subjectColumns.includes(w.objectColumn))) {
    problems.push('The item and object columns cannot also be subject columns');
  }
  if (!w.subjectType) problems.push('Choose what the subject columns are');
  else if (!def.subjects.includes(w.subjectType)) problems.push(`${def.label} cannot be checked for a ${w.subjectType.replace('_', ' ')}`);
  for (const h of [w.itemColumn, w.objectColumn, ...w.subjectColumns]) if (h && !s.headers.includes(h)) problems.push(`Column "${h}" is not in the sheet`);
  return problems;
}

export function blockProblems(s: SheetMeta, b: BlockConfig) {
  if (!s.blocks) return ['No row of C, R, U, D column headings was found'];
  if (!b.subjectType) return ['Choose what the subject names are'];
  if (b.subjectRow >= s.blocks.headingRow) {
    return [`Row ${b.subjectRow} is not above the C, R, U, D headings (row ${s.blocks.headingRow})`];
  }
  if (s.blocks.labelRows.length && !s.blocks.labelRows.some((l) => l.row === b.subjectRow)) {
    return [`Row ${b.subjectRow} has no subject names above the column blocks`];
  }
  return [];
}

function tabProblems(s: SheetMeta, t: TabConfig) {
  if (!t.kind) return ['Choose what this tab lists'];
  if (t.layout === 'wide') return wideProblems(s, t.wide);
  if (t.layout === 'blocks') return blockProblems(s, t.blocks);
  return configProblems(s, t.long);
}

function setSubject(t: TabConfig, subjectType: string): TabConfig {
  if (t.layout === 'blocks') {
    const blockType = (BLOCK_SUBJECT_TYPES as readonly string[]).includes(subjectType) ? (subjectType as BlockSubjectType) : 'profile';
    return { ...t, blocks: { ...t.blocks, subjectType: blockType } };
  }
  if (t.layout === 'wide') return { ...t, wide: { ...t.wide, subjectType: subjectType as SubjectType } };
  return { ...t, long: { ...t.long, subjectType: subjectType as SheetConfig['subjectType'] } };
}

function currentSubject(t: TabConfig): SubjectType | '' {
  if (t.layout === 'blocks') return t.blocks.subjectType && SUBJECT_TYPES.some((s) => s.id === t.blocks.subjectType) ? (t.blocks.subjectType as SubjectType) : '';
  if (t.layout === 'wide') return t.wide.subjectType;
  return t.long.subjectType === 'column' ? '' : t.long.subjectType;
}

function LinkWizard({ link, onDone }: { link?: LinkView; onDone: () => void }) {
  const qc = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [url, setUrl] = useState(link && !link.sourceKind.startsWith('upload') ? (link.sourceRef ?? '') : '');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [tabs, setTabs] = useState<TabConfig[]>([]);
  const [include, setInclude] = useState<boolean[]>([]);
  const [tabScope, setTabScope] = useState<'all' | 'one'>('all');
  const [oneTab, setOneTab] = useState(0);
  const [name, setName] = useState(link?.name ?? '');
  const [environmentId, setEnvironmentId] = useState(link?.environmentId ?? '');
  const [scopeRun, setScopeRun] = useState(link?.scopeFromRunId ?? '');
  const [useApp, setUseApp] = useState(Boolean(link?.app));
  const [appId, setAppId] = useState(link?.app?.definitionId ?? '');
  const [jql, setJql] = useState(link?.jiraJql ?? '');
  const [status, setStatus] = useState(link?.triggerStatus ?? 'Ready for QA');
  const [movers, setMovers] = useState((link?.allowedMovers ?? []).join('; '));
  const [comment, setComment] = useState(link?.commentOnTicket ?? false);
  const [addMissingRows, setAddMissingRows] = useState(link?.addMissingRows ?? false);
  const [addMissingTabs, setAddMissingTabs] = useState<OrgMatrixTabId[]>(link?.addMissingTabs ?? []);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [loadingSource, setLoadingSource] = useState(Boolean(link));
  const envs = useQuery({ queryKey: ['environments'], queryFn: () => api<Env[]>('/api/environments') });
  const runs = useQuery({ queryKey: ['runs'], queryFn: () => api<RunRow[]>('/api/runs') });
  const envRuns = useMemo(
    () => (runs.data ?? []).filter((r) => r.status.startsWith('Completed') && (!environmentId || r.environment_id === environmentId)),
    [runs.data, environmentId],
  );
  const scopePersona = personaNameFromRun(envRuns.find((r) => r.id === scopeRun)?.name);
  const missingOrgTabs = useMemo(() => {
    if (!preview) return [];
    const present = new Set(preview.sheets.map((s) => s.name.trim().toLowerCase()));
    return ORG_MATRIX_TABS.filter((t) => !present.has(t.title.toLowerCase()));
  }, [preview]);
  const apps = useQuery({
    queryKey: ['scope-apps', environmentId],
    queryFn: () => api<{ apps: AppSummary[] }>(`/api/environments/${environmentId}/apps`),
    enabled: useApp && !!environmentId,
    retry: false,
  });
  const appScope = useQuery({
    queryKey: ['scope-app', environmentId, appId],
    queryFn: () => api<AppScopePreview>(`/api/environments/${environmentId}/apps/${appId}/scope`),
    enabled: useApp && !!environmentId && !!appId,
    retry: false,
  });

  const hydrate = (p: Preview, saved?: LinkView) => {
    setPreview(p);
    setLoadError(null);
    const byName = new Map((saved?.sheets ?? []).map((s) => [s.sheetName, s]));
    const nextInclude = p.sheets.map((s) => {
      const prev = byName.get(s.name);
      return prev ? prev.include : sheetMappable(s);
    });
    setTabs(p.sheets.map((s) => tabFromSaved(s, byName.get(s.name))));
    setInclude(nextInclude);
    const selected = nextInclude.map((on, i) => (on ? i : -1)).filter((i) => i >= 0);
    if (saved && selected.length === 1) {
      setTabScope('one');
      setOneTab(selected[0]);
    } else {
      setTabScope('all');
      setOneTab(Math.max(0, nextInclude.findIndex(Boolean)));
    }
    if (saved) {
      setName(saved.name);
      if (!saved.sourceKind.startsWith('upload') && saved.sourceRef) setUrl(saved.sourceRef);
    } else {
      setName((n) => n || p.title.replace(/\.(xlsx|xlsm|csv|txt)$/i, ''));
      if (!link) {
        setAddMissingRows(false);
        setAddMissingTabs([]);
      }
    }
  };
  const setScope = (scope: 'all' | 'one', index = oneTab) => {
    if (!preview) return;
    setTabScope(scope);
    setOneTab(index);
    setInclude(scope === 'all' ? preview.sheets.map((s) => sheetMappable(s)) : preview.sheets.map((_, i) => i === index));
  };
  useEffect(() => {
    if (!link) return;
    let cancelled = false;
    setLoadingSource(true);
    api<Preview>(`/api/matrix/links/${link.id}/source`)
      .then((p) => {
        if (!cancelled) {
          hydrate(p, link);
          setLoadingSource(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err : new Error(String(err)));
          setLoadingSource(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [link?.id]);
  const fromUrl = useMutation({ mutationFn: () => api<Preview>('/api/matrix/preview', { method: 'POST', body: JSON.stringify({ url }) }), onSuccess: (p) => hydrate(p) });
  const fromFile = useMutation({ mutationFn: (f: File) => apiUpload<Preview>('/api/matrix/preview/upload', f), onSuccess: (p) => hydrate(p) });

  const problems = preview ? preview.sheets.map((s, i) => (include[i] ? tabProblems(s, tabs[i]) : [])) : [];
  const liveApp = useApp && appScope.data
    ? {
        definitionId: appScope.data.app.definitionId,
        applicationId: appScope.data.app.applicationId,
        developerName: appScope.data.app.developerName,
        label: appScope.data.app.label,
        objectApiNames: appScope.data.objectApiNames,
        tabNames: appScope.data.tabNames,
      }
    : null;
  const app = liveApp ?? (useApp && link?.app && link.app.definitionId === appId ? link.app : null);
  const ready =
    preview &&
    include.some(Boolean) &&
    problems.every((p) => !p.length) &&
    name.trim() &&
    environmentId &&
    status.trim() &&
    (!useApp || Boolean(app));
  const save = useMutation({
    mutationFn: () =>
      api(link ? `/api/matrix/links/${link.id}` : '/api/matrix/links', {
        method: link ? 'PUT' : 'POST',
        body: JSON.stringify({
          name: name.trim(),
          sourceKind: preview!.sourceKind,
          sourceRef: preview!.sourceRef,
          sourceTitle: preview!.title,
          environmentId,
          scopeFromRunId: scopeRun || null,
          app,
          jiraJql: jql,
          triggerStatus: status.trim(),
          allowedMovers: movers
            .split(/[,;\n]/)
            .map((s) => s.trim())
            .filter(Boolean),
          commentOnTicket: comment,
          enabled: link?.enabled ?? true,
          addMissingRows,
          addMissingTabs,
          sheets: preview!.sheets.map((s, i) => {
            const t = tabs[i];
            if (t.layout === 'wide') {
              return {
                layout: 'wide',
                sheetName: s.name,
                include: include[i],
                accessType: t.wide.accessType || WIDE_ACCESS_TYPES[0],
                subjectType: t.wide.subjectType || 'profile',
                itemColumn: t.wide.itemColumn || s.headers[0],
                ...(t.wide.objectColumn ? { objectColumn: t.wide.objectColumn } : {}),
                subjectColumns: t.wide.subjectColumns.length
                  ? t.wide.subjectColumns
                  : wholeMatrixSubjects(s, t.wide.itemColumn || s.headers[0], t.wide.objectColumn),
                ...(t.wide.subjectsAsRows || s.wide?.subjectsAsRows ? { subjectsAsRows: true } : {}),
                addMissingRows,
              };
            }
            if (t.layout === 'blocks') {
              return {
                layout: 'blocks',
                sheetName: s.name,
                include: include[i],
                subjectType: t.blocks.subjectType || 'profile',
                subjectRow: t.blocks.subjectRow,
                addMissingRows,
                rowMap: {},
              };
            }
            return {
              layout: 'long',
              sheetName: s.name,
              include: include[i],
              accessType: t.long.accessType || 'object_permissions',
              subjectType: t.long.subjectType || 'profile',
              mapping: t.long.mapping,
              addMissingRows,
            };
          }),
        }),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['matrix-links'] });
      onDone();
    },
  });

  return (
    <Card className="space-y-4">
      <h2 className="text-lg font-semibold">{link ? 'Edit matrix link' : 'New matrix link'}</h2>
      <section className="space-y-2">
        <h3 className="text-sm font-semibold">1. The security matrix</h3>
        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-[24rem] flex-1 text-sm">
            Google Sheets or SharePoint/OneDrive link
            <input
              aria-label="Matrix link"
              className={INPUT}
              placeholder="https://docs.google.com/spreadsheets/d/… or https://yourcompany.sharepoint.com/…"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </label>
          <Button disabled={!url.trim() || fromUrl.isPending} onClick={() => fromUrl.mutate()}>
            {fromUrl.isPending ? 'Reading…' : 'Read sheet'}
          </Button>
          <span className="px-1 text-sm text-slate-500">or</span>
          <Button variant="secondary" disabled={fromFile.isPending} onClick={() => fileInput.current?.click()}>
            {fromFile.isPending ? 'Reading…' : 'Upload workbook or CSV'}
          </Button>
          <input
            ref={fileInput}
            type="file"
            aria-label="Upload matrix file"
            accept=".csv,.txt,.xlsx,.xlsm,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) fromFile.mutate(f);
            }}
          />
        </div>
        <ErrorBanner error={(fromUrl.error ?? fromFile.error ?? loadError) as Error | null} />
        {loadingSource ? <p className="text-sm text-slate-500">Reading the linked file…</p> : null}
        {preview ? (
          <div className="space-y-1 text-sm text-slate-700">
            <p>
              {SOURCE_LABEL[preview.sourceKind]}: <strong>{preview.title}</strong>
              {' · '}
              {preview.sheets.length} tab{preview.sheets.length === 1 ? '' : 's'} in this file
            </p>
            <p className="text-xs text-slate-500">
              {preview.sourceKind.startsWith('upload')
                ? 'The download is an updated copy of this same file — same name and format. Match: no change. Unmatch: the cell is updated in place. Extra org rows and extra org tabs are added only if you choose them below. Excel changes are marked sky blue.'
                : 'Each sync adds new tabs in the live file. Match: no change. Unmatch: the cell is updated. Extra org rows and extra org tabs are added only if you choose them below. Existing tabs are not edited.'}
            </p>
            {preview.sourceKind === 'upload_csv' ? (
              <WarningBanner message="This is a CSV, so the updated copy stays a CSV (values only). Choose extra org tabs below if you want an Excel workbook with those sheets added." />
            ) : null}
          </div>
        ) : null}
      </section>

      {preview ? (
        <>
          <section className="space-y-3">
            <h3 className="text-sm font-semibold">2. Map tabs</h3>
            <div className="flex flex-wrap items-center gap-4 text-sm">
              <label className="flex items-center gap-2">
                <input type="radio" name="tab-scope" aria-label="Map all tabs" checked={tabScope === 'all'} onChange={() => setScope('all')} />
                All tabs
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name="tab-scope" aria-label="Map one tab" checked={tabScope === 'one'} onChange={() => setScope('one', oneTab)} />
                One tab
              </label>
              {tabScope === 'one' ? (
                <select aria-label="Tab to map" className={`${SELECT} max-w-xs`} value={String(oneTab)} onChange={(e) => setScope('one', Number(e.target.value))}>
                  {preview.sheets.map((s, i) => (
                    <option key={`${s.name}-${i}`} value={i}>
                      {s.name}
                    </option>
                  ))}
                </select>
              ) : null}
              <span className="text-xs text-slate-500">
                {include.filter(Boolean).length} of {preview.sheets.length} selected
              </span>
            </div>
            <p className="text-xs text-slate-500">
              Tabs that look like a matrix are selected automatically. Others still appear so you can map them. Match leaves the cell as it is. Unmatch updates the cell. Extra org rows and extra org tabs are optional below, so the copy can stay the same layout as the file you uploaded.
            </p>
            <PersonaScopeNote persona={scopePersona} />
            <div className="divide-y divide-slate-200 overflow-hidden rounded-lg border border-slate-200 bg-white">
              {preview.sheets.map((s, i) => {
                const t = tabs[i];
                if (!t || (tabScope === 'one' && i !== oneTab)) return null;
                const setTab = (next: TabConfig) => setTabs((cur) => cur.map((x, j) => (j === i ? next : x)));
                const setIncluded = (on: boolean) => setInclude((cur) => cur.map((v, j) => (j === i ? on : v)));
                const subjects = matrixSubjectsLine(s, t, scopePersona);
                const showSubject = t.kind !== 'personas';
                const mapped = include[i];
                return (
                  <div key={`${s.name}-${i}`} className="space-y-3 bg-slate-50/80 px-3 py-3">
                    <div className="flex flex-wrap items-center gap-3">
                      <label className="flex min-w-0 items-center gap-2 font-medium">
                        <input
                          type="checkbox"
                          className="shrink-0"
                          aria-label={`Map tab ${s.name}`}
                          checked={mapped}
                          onChange={(e) => setIncluded(e.target.checked)}
                        />
                        <span className="truncate">{s.name}</span>
                      </label>
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${t.kind ? 'bg-blue-50 text-blue-800 ring-blue-200' : 'bg-slate-100 text-slate-600 ring-slate-200'}`}>
                        {tabKind(s, t)}
                      </span>
                      <span className="text-xs text-slate-500">{s.rowCount.toLocaleString()} rows</span>
                    </div>
                    <div className="grid gap-3 md:grid-cols-2">
                      <label className="text-sm">
                        This tab is
                        <select
                          aria-label={`This tab is ${s.name}`}
                          className={SELECT}
                          value={t.kind}
                          onChange={(e) => {
                            const kind = e.target.value as TabKind | '';
                            setTab(kind ? applyKind(s, t, kind) : { ...t, kind: '' });
                            if (kind) setIncluded(true);
                          }}
                        >
                          <option value="">Choose…</option>
                          {TAB_KIND_OPTIONS.map((k) => (
                            <option key={k.id} value={k.id}>
                              {k.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      {mapped && t.layout !== 'long' && showSubject ? (
                        <label className="text-sm">
                          Each subject is a
                          <select
                            aria-label={`Subject type for ${s.name}`}
                            className={SELECT}
                            value={t.layout === 'blocks' ? t.blocks.subjectType : currentSubject(t)}
                            onChange={(e) => setTab(setSubject(t, e.target.value as SubjectType))}
                          >
                            <option value="">Choose…</option>
                            {(t.layout === 'blocks' ? BLOCK_SUBJECT_TYPES.map((id) => ({ id, label: id.replace(/_/g, ' ') })) : SUBJECT_TYPES).map((st) => (
                              <option key={st.id} value={st.id}>
                                {st.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      ) : mapped && t.layout !== 'long' && !showSubject ? (
                        <p className="self-end text-sm text-slate-600">Each subject is a persona. The whole matrix on this tab is read.</p>
                      ) : mapped ? null : (
                        <p className="self-end text-sm text-slate-600">Not mapped. This tab is copied as it is.</p>
                      )}
                    </div>
                    {mapped && t.layout === 'long' && t.kind ? (
                      <LongMapping sheet={s} config={t.long} onChange={(long) => setTab({ ...t, long })} />
                    ) : null}
                    {mapped && subjects ? <p className="text-xs text-slate-600">{subjects}</p> : null}
                    {mapped ? <ProblemList problems={problems[i] ?? []} ready="Ready. The whole tab will be compared with the org." /> : null}
                    <details className="text-xs">
                      <summary className="cursor-pointer text-slate-600">Preview first rows</summary>
                      <div className="mt-2">
                        <Table headers={s.headers.length ? s.headers : ['(empty tab)']} rows={s.sample.map((r) => r.map((c) => c || '—'))} />
                      </div>
                    </details>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="space-y-2">
            <h3 className="text-sm font-semibold">3. Missing from this file</h3>
            <p className="text-xs text-slate-500">
              The updated copy keeps this file&apos;s tabs and layout. Choose only the extra org rows or tabs you want added — nothing is appended by default.
            </p>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                aria-label="Add missing object rows from the org"
                checked={addMissingRows}
                onChange={(e) => setAddMissingRows(e.target.checked)}
              />
              <span>Add object rows the org grants that mapped tabs do not list</span>
            </label>
            {missingOrgTabs.length ? (
              <div className="space-y-1">
                <p className="text-sm font-medium">Create tabs that are not in this file</p>
                {missingOrgTabs.map((t) => (
                  <label key={t.id} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      aria-label={`Create ${t.title} tab`}
                      checked={addMissingTabs.includes(t.id)}
                      onChange={(e) =>
                        setAddMissingTabs((cur) => (e.target.checked ? [...cur, t.id] : cur.filter((id) => id !== t.id)))
                      }
                    />
                    {t.title}
                  </label>
                ))}
                {preview.sourceKind === 'upload_csv' && addMissingTabs.length ? (
                  <p className="text-xs text-amber-800">Creating extra tabs turns the result into an Excel workbook, because CSV cannot hold more than one sheet.</p>
                ) : null}
              </div>
            ) : (
              <p className="text-xs text-slate-500">This file already has every org inventory tab the extractor can add.</p>
            )}
          </section>

          <section className="space-y-2">
            <h3 className="text-sm font-semibold">4. The org to check</h3>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="text-sm">
                Org connection *
                <select
                  aria-label="Org connection"
                  className={SELECT}
                  value={environmentId}
                  onChange={(e) => {
                    setEnvironmentId(e.target.value);
                    setScopeRun('');
                    setAppId('');
                  }}
                >
                  <option value="">Choose…</option>
                  {(envs.data ?? []).map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.alias} ({e.label}){e.org_name ? ` — ${e.org_name}` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-sm">
                What to extract
                <select aria-label="Extraction scope" className={SELECT} value={scopeRun} onChange={(e) => setScopeRun(e.target.value)} disabled={!environmentId}>
                  <option value="">Whole org, default categories</option>
                  {envRuns.map((r) => (
                    <option key={r.id} value={r.id}>
                      Same scope as: {r.name || r.id} ({when(r.started_at ?? r.created_at)})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <PersonaScopeNote persona={scopePersona} />
            <p className="text-xs text-slate-500">Each sync runs a fresh read-only extraction of this org, then compares it with the matrix.</p>
            <label className="mt-2 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                aria-label="Limit to an app"
                checked={useApp}
                disabled={!environmentId}
                onChange={() => {
                  setUseApp((v) => !v);
                  setAppId('');
                }}
              />
              Limit to an app — only extract objects and fields on that app's tabs, plus who can see the app
            </label>
            {useApp ? (
              <div className="space-y-2">
                <ErrorBanner error={(apps.error ?? appScope.error) as Error | null} />
                <label className="block text-sm">
                  App
                  <select
                    aria-label="App"
                    className={SELECT}
                    value={appId}
                    onChange={(e) => setAppId(e.target.value)}
                    disabled={!environmentId}
                  >
                    <option value="">{apps.isFetching ? 'Loading apps…' : 'Choose an app'}</option>
                    {(apps.data?.apps ?? []).map((a) => (
                      <option key={a.definitionId} value={a.definitionId}>
                        {a.label} ({a.developerName}
                        {a.uiType ? `, ${a.uiType === 'Aloha' ? 'Classic' : a.uiType}` : ''})
                      </option>
                    ))}
                  </select>
                </label>
                {appScope.isFetching ? <p className="text-sm text-slate-500">Resolving app tabs…</p> : null}
                {appScope.data ? (
                  <p className="text-xs text-slate-600">
                    <strong>{appScope.data.objectApiNames.length}</strong> object(s) from <strong>{appScope.data.tabs.length}</strong> tab(s).
                    {appScope.data.unmappedTabs.length ? ` Not tied to an object: ${appScope.data.unmappedTabs.join(', ')}.` : ''}
                  </p>
                ) : null}
              </div>
            ) : null}
            <WarningBanner
              message={
                environmentId
                  ? sheetOrgMismatch(
                      preview.sheetOrg,
                      (envs.data ?? []).find((e) => e.id === environmentId) ?? null,
                    )
                  : null
              }
            />
          </section>

          <section className="space-y-2">
            <h3 className="text-sm font-semibold">5. Jira trigger</h3>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="text-sm">
                Link name *
                <input aria-label="Link name" className={INPUT} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <label className="text-sm">
                Start when a ticket moves to *
                <input aria-label="Trigger status" className={INPUT} value={status} onChange={(e) => setStatus(e.target.value)} />
              </label>
              <label className="text-sm md:col-span-2">
                Only tickets matching this JQL (optional)
                <input
                  aria-label="Jira filter"
                  className={INPUT}
                  placeholder='project = SF AND component = "Security"'
                  value={jql}
                  onChange={(e) => setJql(e.target.value)}
                />
              </label>
              <label className="text-sm md:col-span-2">
                Only when moved by (optional; Jira emails, account IDs, or names, comma-separated)
                <input aria-label="Allowed movers" className={INPUT} placeholder="dev.lead@example.com, architect@example.com" value={movers} onChange={(e) => setMovers(e.target.value)} />
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" aria-label="Comment on ticket" checked={comment} onChange={(e) => setComment(e.target.checked)} />
                Add a comment to the ticket when the matrix is updated
              </label>
            </div>
          </section>

          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={!ready || save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? 'Saving…' : link ? 'Save changes' : 'Save link'}
            </Button>
            <Button variant="ghost" onClick={onDone}>
              Cancel
            </Button>
            {!include.some(Boolean) ? <span className="text-sm text-slate-500">Include at least one tab.</span> : null}
          </div>
          <ErrorBanner error={save.error as Error | null} />
        </>
      ) : (
        <div className="space-y-2">
          {loadingSource ? <p className="text-sm text-slate-500">Reading the linked file…</p> : null}
          <ErrorBanner error={loadError} />
          <Button variant="ghost" onClick={onDone}>
            Cancel
          </Button>
        </div>
      )}
    </Card>
  );
}

function RunNow({ link }: { link: LinkView }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [ticket, setTicket] = useState('');
  const [runId, setRunId] = useState('');
  const runs = useQuery({ queryKey: ['runs'], queryFn: () => api<RunRow[]>('/api/runs'), enabled: open });
  const run = useMutation({
    mutationFn: () =>
      api('/api/matrix/links/' + link.id + '/run', {
        method: 'POST',
        body: JSON.stringify({ ticketKey: ticket.trim(), ...(runId ? { runId } : {}) }),
      }),
    onSuccess: () => {
      setOpen(false);
      setTicket('');
      void qc.invalidateQueries({ queryKey: ['matrix-syncs'] });
    },
  });
  if (!open) {
    return (
      <Button variant="secondary" onClick={() => setOpen(true)}>
        Run now…
      </Button>
    );
  }
  const own = (runs.data ?? []).filter((r) => r.status.startsWith('Completed') && r.environment_id === link.environmentId);
  const runPersona = personaNameFromRun(own.find((r) => r.id === runId)?.name);
  return (
    <div className="space-y-2 rounded-md border border-slate-200 p-2">
      <input
        aria-label={`Ticket key for ${link.name} (optional)`}
        className={INPUT}
        placeholder="PROJ-123 (optional)"
        value={ticket}
        onChange={(e) => setTicket(e.target.value.toUpperCase())}
      />
      <select aria-label={`Run for ${link.name}`} className={SELECT} value={runId} onChange={(e) => setRunId(e.target.value)}>
        <option value="">Extract again now (read-only)</option>
        {own.map((r) => (
          <option key={r.id} value={r.id}>
            Use existing run: {r.name || r.id}
          </option>
        ))}
      </select>
      <PersonaScopeNote persona={runPersona} />
      <div className="flex gap-2">
        <Button disabled={run.isPending} onClick={() => run.mutate()}>
          Start
        </Button>
        <Button variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
      <WarningBanner message={link.orgWarning} />
      <ErrorBanner error={run.error as Error | null} />
    </div>
  );
}

function LinksList({ links, onEdit }: { links: LinkView[]; onEdit: (link: LinkView) => void }) {
  const qc = useQueryClient();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['matrix-links'] });
  const toggle = useMutation({
    mutationFn: (l: LinkView) => api(`/api/matrix/links/${l.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !l.enabled }) }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/api/matrix/links/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      refresh();
      void qc.invalidateQueries({ queryKey: ['matrix-syncs'] });
    },
  });
  return (
    <>
      <Table
        headers={['Link', 'Sheet', 'Org', 'Jira trigger', 'Last sync', 'Active', '']}
        rows={links.map((l) => [
          <span className="font-medium">{l.name}</span>,
          <span>
            {SOURCE_LABEL[l.sourceKind]}
            <span className="block break-all text-xs text-slate-500">
              {l.sourceKind.startsWith('upload') || !l.sourceRef ? (
                l.sourceTitle
              ) : (
                <a className="text-blue-700 underline" href={l.sourceRef} target="_blank" rel="noreferrer">
                  {l.sourceTitle || 'Open sheet'}
                </a>
              )}
              {' · '}
              {l.sheets.filter((s) => s.include).length} tab(s)
            </span>
          </span>,
          <span>
            {l.environmentAlias ?? l.environmentId}
            <span className="block text-xs text-slate-500">
              {l.environmentLabel} · {l.scopeSummary}
            </span>
            {l.orgWarning ? <span className="mt-1 block text-xs text-amber-800">{l.orgWarning}</span> : null}
          </span>,
          <span>
            Moved to "{l.triggerStatus}"
            <span className="block break-all text-xs text-slate-500">{l.jiraJql || 'Any ticket'}</span>
            {l.allowedMovers.length ? <span className="block text-xs text-slate-500">By: {l.allowedMovers.join(', ')}</span> : null}
          </span>,
          when(l.lastSyncedAt),
          <label className="flex items-center gap-1 text-xs">
            <input type="checkbox" aria-label={`Active ${l.name}`} checked={l.enabled} onChange={() => toggle.mutate(l)} />
            {l.enabled ? 'On' : 'Off'}
          </label>,
          <div className="flex flex-col gap-2">
            <RunNow link={l} />
            <Button variant="secondary" aria-label={`Edit ${l.name}`} onClick={() => onEdit(l)}>
              Edit
            </Button>
            <Button variant="ghost" disabled={remove.isPending} onClick={() => window.confirm(`Delete the link "${l.name}" and its sync history?`) && remove.mutate(l.id)}>
              Delete
            </Button>
          </div>,
        ])}
      />
      <ErrorBanner error={(toggle.error ?? remove.error) as Error | null} />
    </>
  );
}

function SyncHistory() {
  const qc = useQueryClient();
  const syncs = useQuery({
    queryKey: ['matrix-syncs'],
    queryFn: () => api<SyncView[]>('/api/matrix/syncs'),
    refetchInterval: (q) => ((q.state.data ?? []).some((s) => ACTIVE.has(s.status)) ? 3000 : 30000),
  });
  const retry = useMutation({
    mutationFn: (id: string) => api(`/api/matrix/syncs/${id}/retry`, { method: 'POST' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['matrix-syncs'] }),
  });
  const rows = syncs.data ?? [];
  const finished = rows.filter((s) => !ACTIVE.has(s.status)).length;
  useEffect(() => {
    void qc.invalidateQueries({ queryKey: ['matrix-links'] });
  }, [finished, qc]);
  if (!rows.length) return <p className="text-sm text-slate-500">No syncs yet. They appear here when a ticket moves to the trigger status, or when you use Run now.</p>;
  return (
    <>
      <Table
        headers={['Ticket', 'Link', 'Triggered', 'Status', 'Result', 'Open']}
        rows={rows.map((s) => [
          <span>
            <span className="font-medium">{s.ticket_key || 'No ticket'}</span>
            {s.ticket_summary ? <span className="block text-xs text-slate-500">{s.ticket_summary}</span> : null}
          </span>,
          s.link_name ?? '—',
          <span>
            {s.trigger === 'jira' ? `Jira, by ${s.moved_by ?? 'unknown'}` : 'Run now'}
            <span className="block text-xs text-slate-500">{when(s.transitioned_at)}</span>
          </span>,
          <span>
            <StatusBadge value={s.status} />
            {s.stage && ACTIVE.has(s.status) ? <span className="block text-xs text-slate-500">{s.stage}</span> : null}
            {s.error ? <span className="block max-w-xs text-xs text-red-700">{s.error}</span> : null}
          </span>,
          s.output ? (
            <span className="text-xs">
              {s.output.changed} changed · {s.output.added} added · {s.output.unchecked} not checked
              <span className="block text-slate-500">Tabs: {s.output.tabs.join(', ')}</span>
              {s.output.comment ? <span className="block text-slate-500">Jira comment: {s.output.comment}</span> : null}
              {s.output.orgWarning ? <span className="mt-1 block text-amber-800">{s.output.orgWarning}</span> : null}
            </span>
          ) : (
            '—'
          ),
          <div className="flex flex-col gap-1 text-sm">
            {s.output?.url ? (
              <a className="text-blue-700 underline" href={s.output.url} target="_blank" rel="noreferrer">
                Open updated sheet
              </a>
            ) : null}
            {s.output?.filename ? (
              <DownloadLink primary href={`/api/matrix/syncs/${s.id}/download`}>
                Download updated file
              </DownloadLink>
            ) : null}
            {s.validation_id && s.run_id && s.status === 'Completed' ? (
              <Link className="text-blue-700 underline" to={`/validate?run=${encodeURIComponent(s.run_id)}&validation=${encodeURIComponent(s.validation_id)}`}>
                Check results
              </Link>
            ) : null}
            {s.run_id ? (
              <Link className="text-blue-700 underline" to={`/results/${encodeURIComponent(s.run_id)}`}>
                Run{s.run_name ? `: ${s.run_name}` : ''}
              </Link>
            ) : null}
            {s.status === 'Failed' ? (
              <Button variant="secondary" disabled={retry.isPending} onClick={() => retry.mutate(s.id)}>
                Retry
              </Button>
            ) : null}
          </div>,
        ])}
      />
      <ErrorBanner error={retry.error as Error | null} />
    </>
  );
}

export default function MatrixSync() {
  const integrations = useQuery({ queryKey: ['integrations'], queryFn: () => api<Integrations>('/api/integrations') });
  const links = useQuery({ queryKey: ['matrix-links'], queryFn: () => api<LinkView[]>('/api/matrix/links') });
  const [wizard, setWizard] = useState<LinkView | 'new' | null>(null);
  const i = integrations.data;
  return (
    <>
      <PageHeader
        title="Update your matrix"
        subtitle="Point at your Excel or CSV. We’ll fill unmatched cells in the same file. Changes in Excel are sky blue. Extra rows and tabs are added only if you choose them. Salesforce is never changed."
        icon={
          <IconBadge tone="lime">
            <Sparkles className="h-5 w-5" />
          </IconBadge>
        }
      />
      <div className="space-y-6">
        <section className="space-y-3">
          <h2 className="text-lg font-extrabold">Apps you connect</h2>
          <ErrorBanner error={integrations.error as Error | null} />
          {i ? (
            <div className="grid gap-4 xl:grid-cols-3">
              <JiraCard key={`jira-${i.jira.baseUrl ?? ''}`} cfg={i.jira} />
              <GoogleCard key={`google-${i.google.account ?? i.google.clientEmail ?? ''}-${i.google.quotaProject ?? ''}`} cfg={i.google} />
              <MicrosoftCard key={`ms-${i.microsoft.clientId ?? ''}`} cfg={i.microsoft} />
            </div>
          ) : null}
          <p className="text-xs text-slate-500">Credentials are encrypted on the server and never sent back to the browser. Uploaded Excel and CSV files need no connection.</p>
        </section>

        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-extrabold">Your matrices</h2>
            {!wizard ? <Button onClick={() => setWizard('new')}>Add a matrix</Button> : null}
          </div>
          {wizard ? (
            <LinkWizard key={wizard === 'new' ? 'new' : wizard.id} link={wizard === 'new' ? undefined : wizard} onDone={() => setWizard(null)} />
          ) : null}
          {(links.data ?? []).length ? (
            <LinksList links={links.data!} onEdit={(l) => setWizard(l)} />
          ) : !wizard ? (
            <p className="text-sm text-indigo-700/70">No matrices yet. Add one to fill a sheet from Salesforce.</p>
          ) : null}
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-extrabold">Past updates</h2>
          <SyncHistory />
        </section>
      </div>
    </>
  );
}
