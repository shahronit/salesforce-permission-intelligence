import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WebOAuthServer } from '@salesforce/core';
import { config } from '../config.js';
import { getDb, nowIso, newId } from '../db/client.js';
import { audit } from '../auth.js';
import { getGateway, resetGateway } from './gateway.js';

export type ConnectJob = {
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
  startedAt: string;
  verificationUrl: string | null;
  userCode: string | null;
};

const jobs = new Map<string, ConnectJob>();

const CLI_ENV = {
  SF_SKIP_NEW_VERSION_CHECK: 'true',
  SF_DISABLE_TELEMETRY: 'true',
  SF_AUTOUPDATE_DISABLE: 'true',
  SF_HIDE_RELEASE_NOTES: 'true',
  OCLIF_DISABLE_CLIENT_UPDATE: 'true',
};

export function buildLoginArgs(alias: string, instanceUrl: string, headless: boolean) {
  const args = ['org', 'login', 'web', '--alias', alias, '--instance-url', instanceUrl];
  if (headless) args.push('--device-code');
  return args;
}

export function salesforceCliCommand(repoRoot: string) {
  const bin = process.platform === 'win32' ? 'sf.cmd' : 'sf';
  const candidates = [
    path.join(repoRoot, 'node_modules', '.bin', bin),
    path.join(repoRoot, '.sf-cli', 'node_modules', '.bin', bin),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? bin;
}

export function salesforceCliLaunch(repoRoot: string) {
  const runJs = [
    path.join(repoRoot, 'node_modules', '@salesforce', 'cli', 'bin', 'run.js'),
    path.join(repoRoot, '.sf-cli', 'node_modules', '@salesforce', 'cli', 'bin', 'run.js'),
  ].find((candidate) => fs.existsSync(candidate));
  if (runJs) return { command: process.execPath, prefix: [runJs], shell: false };
  return { command: salesforceCliCommand(repoRoot), prefix: [] as string[], shell: process.platform === 'win32' };
}

export function parseDeviceLogin(output: string) {
  const urls = output.match(/https:\/\/[^\s"'<>]+/g) ?? [];
  const verificationUrl = urls.find((url) => /salesforce|device|connect/i.test(url)) ?? urls[0] ?? null;
  const userCode =
    output.match(/user[_\s-]?code[=:\s]+([A-Z0-9-]{4,})/i)?.[1] ??
    output.match(/enter(?: the)? code[:\s]+([A-Z0-9-]{4,})/i)?.[1] ??
    null;
  return { verificationUrl, userCode };
}

export function defaultLoginUrl(label: string, custom?: string) {
  if (custom?.trim()) return custom.trim().replace(/\/+$/, '');
  if (label === 'Production') return 'https://login.salesforce.com';
  return 'https://test.salesforce.com';
}

export function normalizeAuthorizeUrl(url: string) {
  const parsed = new URL(url);
  parsed.searchParams.set('response_type', 'code');
  if (parsed.searchParams.has('code_challenge') && !parsed.searchParams.has('code_challenge_method')) {
    parsed.searchParams.set('code_challenge_method', 'S256');
  }
  return parsed.toString();
}

export function windowsBrowserArgs(url: string) {
  return ['url.dll,FileProtocolHandler', url] as const;
}

export function openBrowser(url: string) {
  const child =
    process.platform === 'win32'
      ? spawn('rundll32', [...windowsBrowserArgs(url)], { stdio: 'ignore', windowsHide: true, detached: true })
      : process.platform === 'darwin'
        ? spawn('open', [url], { stdio: 'ignore', detached: true })
        : spawn('xdg-open', [url], { stdio: 'ignore', detached: true });
  child.unref();
}

export function getConnectJob(id: string) {
  return jobs.get(id) ?? null;
}

export async function startWebLogin(input: { alias: string; label: string; loginUrl?: string }): Promise<ConnectJob> {
  const alias = input.alias.trim();
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(alias)) {
    throw Object.assign(new Error('Alias may contain letters, numbers, dots, underscores, and hyphens only'), { statusCode: 400 });
  }
  const label = input.label === 'Production' ? 'Production' : input.label === 'Sandbox' ? 'Sandbox' : 'Unknown';
  const instanceUrl = defaultLoginUrl(label, input.loginUrl);
  const job: ConnectJob = {
    id: newId('login_'),
    alias,
    label,
    instanceUrl,
    status: 'running',
    message: 'Opening Salesforce login…',
    environmentId: null,
    orgName: null,
    orgId: null,
    classified: null,
    startedAt: nowIso(),
    verificationUrl: null,
    userCode: null,
  };
  jobs.set(job.id, job);
  audit('environment.login.start', job.id, alias);

  if (config.isTest || config.gateway === 'fixture') {
    void finishFixture(job);
    return job;
  }

  if (config.headless) {
    job.message = 'Waiting for the Salesforce device login link. Open it in your browser and enter the code.';
    startCliLogin(job);
    return job;
  }

  try {
    await startCoreWebLogin(job);
  } catch (err) {
    job.message = `Direct login did not start (${err instanceof Error ? err.message : String(err)}). Trying Salesforce CLI…`;
    startCliLogin(job);
  }
  return job;
}

async function startCoreWebLogin(job: ConnectJob) {
  const oauthServer = await WebOAuthServer.create({ oauthConfig: { loginUrl: job.instanceUrl, useVerifier: true } });
  await oauthServer.start();
  const authUrl = normalizeAuthorizeUrl(oauthServer.getAuthorizationUrl());
  job.verificationUrl = authUrl;
  job.message = 'Salesforce login is opening in your browser. Finish sign-in, then return here. If nothing opens, use Open Salesforce login.';
  openBrowser(authUrl);
  void oauthServer
    .authorizeAndSave()
    .then(async (authInfo) => {
      await authInfo.handleAliasAndDefaultSettings({ alias: job.alias, setDefault: false, setDefaultDevHub: false });
      await completeVerified(job);
    })
    .catch((err: unknown) => {
      job.status = 'failed';
      job.message = err instanceof Error ? err.message : String(err);
    });
}

function startCliLogin(job: ConnectJob) {
  const launch = salesforceCliLaunch(config.repoRoot);
  const child = spawn(launch.command, [...launch.prefix, ...buildLoginArgs(job.alias, job.instanceUrl, config.headless)], {
    shell: launch.shell,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...CLI_ENV },
  });
  let output = '';
  const capture = (chunk: unknown) => {
    output += String(chunk);
    const parsed = parseDeviceLogin(output);
    if (parsed.verificationUrl) {
      job.verificationUrl = parsed.verificationUrl;
      if (!config.headless) openBrowser(parsed.verificationUrl);
    }
    if (parsed.userCode) job.userCode = parsed.userCode;
    const redacted = redact(output);
    if (redacted) job.message = redacted;
  };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);
  child.on('error', (err) => {
    job.status = 'failed';
    job.message = `Could not start Salesforce CLI: ${err.message}. Run npm run setup so the CLI is installed with the app.`;
  });
  child.on('close', (code) => {
    void (async () => {
      if (code !== 0) {
        job.status = 'failed';
        job.message = redact(output) || `Salesforce CLI login exited with code ${code}`;
        return;
      }
      await completeVerified(job);
    })();
  });
}

async function completeVerified(job: ConnectJob) {
  try {
    const saved = await saveVerifiedEnvironment(job.alias, job.label);
    job.status = 'succeeded';
    job.message = `Connected ${saved.identity.name} (${saved.classified}).`;
    job.environmentId = saved.id;
    job.orgName = saved.identity.name;
    job.orgId = saved.identity.orgId;
    job.classified = saved.classified;
    if (saved.warning) job.message += ` ${saved.warning}`;
  } catch (err) {
    job.status = 'failed';
    job.message = err instanceof Error ? err.message : String(err);
  }
}

async function finishFixture(job: ConnectJob) {
  try {
    const saved = await saveVerifiedEnvironment(job.alias, job.label);
    job.status = 'succeeded';
    job.environmentId = saved.id;
    job.orgName = saved.identity.name;
    job.orgId = saved.identity.orgId;
    job.classified = saved.classified;
    job.message = `Connected ${saved.identity.name} (${saved.classified}).`;
  } catch (err) {
    job.status = 'failed';
    job.message = err instanceof Error ? err.message : String(err);
  }
}

export async function saveVerifiedEnvironment(alias: string, intendedLabel: string) {
  await resetGateway();
  const gw = await getGateway();
  const identity = await gw.verifyOrg(alias);
  const classified = identity.isSandbox ? 'Sandbox' : 'Production';
  const warning =
    intendedLabel !== 'Unknown' && intendedLabel !== classified
      ? `Intended label ${intendedLabel} does not match verified ${classified}. The verified classification is stored.`
      : null;
  const db = getDb();
  const existing = db.prepare('SELECT id FROM environments WHERE alias = ?').get(alias) as { id: string } | undefined;
  const id = existing?.id ?? newId('env_');
  if (existing) {
    db.prepare(
      `UPDATE environments SET verified_org_id=?, org_name=?, instance_url=?, instance_name=?, organization_type=?,
       api_version=?, is_sandbox=?, username=?, last_validated_at=?, status=?, label=? WHERE id=?`,
    ).run(
      identity.orgId,
      identity.name,
      identity.instanceUrl,
      identity.instanceName,
      identity.organizationType,
      identity.apiVersion,
      identity.isSandbox ? 1 : 0,
      identity.username,
      nowIso(),
      'Connected',
      classified,
      id,
    );
  } else {
    db.prepare(
      `INSERT INTO environments(id,alias,label,verified_org_id,org_name,instance_url,instance_name,organization_type,api_version,is_sandbox,username,last_validated_at,status,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      alias,
      classified,
      identity.orgId,
      identity.name,
      identity.instanceUrl,
      identity.instanceName,
      identity.organizationType,
      identity.apiVersion,
      identity.isSandbox ? 1 : 0,
      identity.username,
      nowIso(),
      'Connected',
      nowIso(),
    );
  }
  audit('environment.connected', id, `${alias} ${identity.orgId}`);
  return { id, identity, classified, warning };
}

function redact(text: string) {
  return text
    .replace(/force:\/\/[^\s]+/g, '[redacted-auth-url]')
    .replace(/refresh_token=[^&\s]+/gi, 'refresh_token=[redacted]')
    .replace(/access_token=[^&\s]+/gi, 'access_token=[redacted]')
    .trim()
    .slice(-1500);
}
