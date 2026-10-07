import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { Button, Card, ErrorBanner, PageHeader, StatusBadge, Table } from '../components';

type ConnectJob = {
  id: string;
  alias: string;
  label: string;
  instanceUrl: string;
  status: 'running' | 'succeeded' | 'failed';
  message: string;
  environmentId: string | null;
  orgName: string | null;
  orgId: string | null;
  classified: string | null;
  verificationUrl?: string | null;
  userCode?: string | null;
};

export default function Environments() {
  const qc = useQueryClient();
  const envs = useQuery({ queryKey: ['envs'], queryFn: () => api<any[]>('/api/environments') });
  const cli = useQuery({ queryKey: ['cli'], queryFn: () => api<any[]>('/api/environments/cli-orgs') });
  const caps = useQuery({ queryKey: ['caps'], queryFn: () => api<any>('/api/capabilities') });
  const health = useQuery({ queryKey: ['health'], queryFn: () => api<{ headless?: boolean }>('/api/health') });
  const headless = Boolean(health.data?.headless);
  const [alias, setAlias] = useState('');
  const [label, setLabel] = useState<'Production' | 'Sandbox'>('Sandbox');
  const [loginUrl, setLoginUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);

  const job = useQuery({
    queryKey: ['connect-job', jobId],
    queryFn: () => api<ConnectJob>(`/api/environments/connect/${jobId}`),
    enabled: Boolean(jobId),
    refetchInterval: (q) => (q.state.data?.status === 'running' ? 2000 : false),
  });

  useEffect(() => {
    if (job.data?.status === 'succeeded') {
      void qc.invalidateQueries({ queryKey: ['envs'] });
      void qc.invalidateQueries({ queryKey: ['cli'] });
    }
  }, [job.data?.status, qc]);

  const connect = useMutation({
    mutationFn: async () => {
      const known = (cli.data ?? []).find(
        (o: { alias?: string; username?: string }) => o.alias === alias || o.username === alias,
      );
      if (known) {
        const saved = await api<{ identity: { name: string; orgId: string }; classified: string; warning?: string | null }>(
          '/api/environments/import',
          {
            method: 'POST',
            body: JSON.stringify({ alias: known.alias ?? known.username, label }),
          },
        );
        return { mode: 'import' as const, saved };
      }
      const job = await api<ConnectJob>('/api/environments/connect', {
        method: 'POST',
        body: JSON.stringify({ alias, label, loginUrl: loginUrl || undefined }),
      });
      return { mode: 'login' as const, job };
    },
    onSuccess: (res) => {
      setError(null);
      if (res.mode === 'login') {
        setNotice(null);
        setJobId(res.job.id);
        return;
      }
      setNotice(`Connected ${res.saved.identity.name} (${res.saved.classified}).`);
      void qc.invalidateQueries({ queryKey: ['envs'] });
      void qc.invalidateQueries({ queryKey: ['cli'] });
      setJobId(null);
    },
    onError: (e: Error) => setError(e.message),
  });

  const placeholder = label === 'Production' ? 'https://login.salesforce.com' : 'https://test.salesforce.com';

  return (
    <>
      <PageHeader
        title="Environment Settings"
        subtitle={
          headless
            ? 'Connect Salesforce with a device login. Open the link shown here, enter the code, and tokens stay in the Salesforce CLI on this server.'
            : 'Connect Salesforce with a browser login. Tokens stay in Salesforce CLI and are never shown in this app. Organization type is verified from Organization.IsSandbox.'
        }
      />
      <ErrorBanner error={error} />
      {notice ? <div className="mb-4 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{notice}</div> : null}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <h2 className="font-semibold">Connect a new Salesforce org</h2>
          <p className="mt-1 text-sm text-slate-600">
            {headless
              ? 'This shows a Salesforce device-login link and code. Sign in with a read-only user when possible. The app only runs queries, describes, and metadata retrieves.'
              : 'This opens the Salesforce login page. Sign in with a read-only user when possible. The app only runs queries, describes, and metadata retrieves.'}
          </p>
          <label className="mt-3 block text-sm" htmlFor="alias">
            CLI alias
          </label>
          <input
            id="alias"
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
            placeholder="tnsiSandbox"
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
          />
          <label className="mt-3 block text-sm" htmlFor="env-label">
            Intended environment
          </label>
          <select
            id="env-label"
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
            value={label}
            onChange={(e) => setLabel(e.target.value as typeof label)}
          >
            <option>Sandbox</option>
            <option>Production</option>
          </select>
          <label className="mt-3 block text-sm" htmlFor="login-url">
            Login URL (optional My Domain)
          </label>
          <input
            id="login-url"
            className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
            placeholder={placeholder}
            value={loginUrl}
            onChange={(e) => setLoginUrl(e.target.value)}
          />
          <div className="mt-3">
            <Button disabled={!alias || connect.isPending || job.data?.status === 'running'} onClick={() => connect.mutate()}>
              {connect.isPending || job.data?.status === 'running' ? 'Waiting for Salesforce login…' : 'Connect with Salesforce'}
            </Button>
          </div>
          {job.data ? (
            <div className="mt-3 rounded-md border border-slate-200 bg-slate-50 p-3 text-sm">
              <div className="flex items-center justify-between">
                <span className="font-medium">Login status</span>
                <StatusBadge value={job.data.status} />
              </div>
              <p className="mt-2 whitespace-pre-wrap break-all text-slate-700">{job.data.message}</p>
              {job.data.verificationUrl ? (
                <p className="mt-2">
                  <a className="text-sky-700 underline" href={job.data.verificationUrl} target="_blank" rel="noreferrer">
                    Open Salesforce login
                  </a>
                  {job.data.userCode ? <span className="mt-1 block font-medium">Code: {job.data.userCode}</span> : null}
                </p>
              ) : null}
              {job.data.orgId ? (
                <p className="mt-1 text-xs text-slate-500">
                  {job.data.orgName} · {job.data.orgId} · {job.data.classified}
                </p>
              ) : null}
            </div>
          ) : null}
        </Card>
        <Card>
          <h2 className="font-semibold">Salesforce CLI orgs on this machine</h2>
          <p className="mt-1 text-sm text-slate-600">Import an org you already authorized with Salesforce CLI.</p>
          <ul className="mt-3 space-y-2 text-sm">
            {(cli.data ?? []).length === 0 ? <li className="text-slate-500">No CLI orgs found yet.</li> : null}
            {(cli.data ?? []).map((o) => (
              <li key={o.username} className="flex items-start justify-between gap-2 rounded-md border border-slate-200 p-2">
                <span>
                  <span className="font-medium">{o.alias ?? o.username}</span>
                  <span className="mt-0.5 block text-xs text-slate-500">
                    {o.orgId ?? 'unknown org'} · {o.instanceUrl}
                  </span>
                </span>
                <Button
                  variant="secondary"
                  onClick={async () => {
                    setError(null);
                    try {
                      await api('/api/environments/import', {
                        method: 'POST',
                        body: JSON.stringify({
                          alias: o.alias ?? o.username,
                          label: o.isSandbox ? 'Sandbox' : 'Unknown',
                        }),
                      });
                      void qc.invalidateQueries({ queryKey: ['envs'] });
                    } catch (err) {
                      setError(err instanceof Error ? err.message : String(err));
                    }
                  }}
                >
                  Connect this org
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      </div>
      <div className="mt-4">
        <Table
          headers={['Alias', 'Label', 'Org', 'Org ID', 'API', 'Status', 'Last check', 'Actions']}
          rows={(envs.data ?? []).map((e) => [
            e.alias,
            e.label,
            e.org_name,
            e.verified_org_id,
            e.api_version,
            <StatusBadge value={e.status} />,
            e.last_validated_at,
            <Button
              key={e.id}
              variant="secondary"
              onClick={async () => {
                setError(null);
                try {
                  await api(`/api/environments/${e.id}/test`, { method: 'POST' });
                  void qc.invalidateQueries({ queryKey: ['envs'] });
                } catch (err) {
                  setError(err instanceof Error ? err.message : String(err));
                }
              }}
            >
              Test Connection
            </Button>,
          ])}
        />
      </div>
      <Card className="mt-4">
        <h2 className="font-semibold">Discovered capabilities</h2>
        <p className="mt-2 text-sm text-slate-600">
          MCP available: {String(caps.data?.mcpAvailable)} {caps.data?.mcpError ? `· ${caps.data.mcpError}` : ''}
        </p>
        <p className="text-sm text-slate-600">Direct API available: {String(caps.data?.apiAvailable)}</p>
        <ul className="mt-2 list-disc pl-5 text-sm text-slate-700">
          {(caps.data?.mcpTools ?? []).map((t: any) => (
            <li key={t.name}>{t.name}</li>
          ))}
        </ul>
      </Card>
    </>
  );
}
