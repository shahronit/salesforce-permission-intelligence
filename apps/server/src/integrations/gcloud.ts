import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import { nowIso } from '../db/client.js';
import { SHEETS_SCOPE, parseUserCredentials, tokenInfo, userAccessToken } from './google.js';
import { IntegrationError } from './http.js';
import { getSecretJson, setSecretJson } from './secrets.js';
import { saveIntegration } from './store.js';

/**
 * gcloud application-default login always requires cloud-platform. Sheets is extra, so the Cloud SDK's own
 * sign-in app cannot request it — a Desktop OAuth client can request both.
 */
const LOGIN_SCOPES = ['openid', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/cloud-platform', SHEETS_SCOPE];
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const OAUTH_CLIENT_KEY = 'google_oauth_client';

export const OAUTH_SETUP_URLS = {
  sheetsApi: 'https://console.cloud.google.com/apis/library/sheets.googleapis.com',
  consent: 'https://console.cloud.google.com/apis/credentials/consent',
  desktopClient: 'https://console.cloud.google.com/apis/credentials/oauthclient',
};

const NEEDS_CLIENT =
  'Google blocks the Cloud SDK sign-in app from opening Google Sheets. Create an OAuth client of type Desktop app in Google Cloud, upload its JSON, then sign in again.';

/** Usual Windows and user-profile install folders for the Google Cloud CLI. */
function gcloudInstallCandidates() {
  const names = process.platform === 'win32' ? ['gcloud.cmd', 'gcloud.exe'] : ['gcloud'];
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA, os.homedir()].filter(Boolean) as string[];
  const bins = roots.flatMap((root) => [
    path.join(root, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin'),
    path.join(root, 'google-cloud-sdk', 'bin'),
  ]);
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return [...bins, ...pathDirs].flatMap((dir) => names.map((name) => path.join(dir, name)));
}

/** Full path to gcloud when it is installed, even if PATH was not refreshed after install. */
export function findGcloud(): string | null {
  return gcloudInstallCandidates().find((p) => fs.existsSync(p)) ?? null;
}

/** The gcloud command. SPI_GCLOUD_PATH may give a full path, or a command line for tests. */
function gcloudCommand() {
  const override = process.env.SPI_GCLOUD_PATH?.trim();
  if (override) return override;
  const found = findGcloud();
  return found ? quoteArg(found) : 'gcloud';
}

/** Where gcloud saves the application-default login of the person using this computer. */
export function adcFile() {
  const dir =
    process.env.CLOUDSDK_CONFIG ||
    (process.platform === 'win32'
      ? path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'gcloud')
      : path.join(os.homedir(), '.config', 'gcloud'));
  return path.join(dir, 'application_default_credentials.json');
}

export function loginCommand(withClientFile = true) {
  return `gcloud auth application-default login --scopes=${LOGIN_SCOPES.join(',')}${withClientFile ? ' --client-id-file=client_secret.json' : ''}`;
}

/** Hosted deployments have no browser or person at the server, so the CLI sign-in only runs locally. */
export function gcloudLoginAllowed() {
  return process.env.RENDER !== 'true' && process.env.SPI_DISABLE_GCLOUD_LOGIN !== '1';
}

function quoteArg(value: string) {
  if (!/^[\w:\\/. ~()@-]+$/.test(value)) throw new IntegrationError('The app data folder path has characters gcloud cannot be given safely.', 500);
  return `"${value}"`;
}

/** Runs gcloud through the shell, which Windows needs for gcloud.cmd. Arguments are fixed or quoted paths. */
function runGcloud(args: string[], opts: { allowPrompts?: boolean } = {}): ChildProcess {
  return spawn(`${gcloudCommand()} ${args.join(' ')}`, {
    shell: true,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      CLOUDSDK_CORE_DISABLE_PROMPTS: opts.allowPrompts ? '0' : '1',
    },
  });
}

let versionCache: { at: number; value: string | null } | null = null;

/** The installed gcloud version, or null when gcloud is not installed or does not run. */
export async function gcloudVersion(): Promise<string | null> {
  if (versionCache && Date.now() - versionCache.at < 60_000) return versionCache.value;
  const value = await new Promise<string | null>((resolve) => {
    let out = '';
    let p: ChildProcess;
    try {
      p = runGcloud(['--version']);
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      p.kill();
      resolve(null);
    }, 30_000);
    p.stdout?.on('data', (d) => (out += String(d)));
    p.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? (out.match(/Google Cloud SDK [\d.]+/)?.[0] ?? 'Google Cloud SDK') : null);
    });
  });
  versionCache = { at: Date.now(), value };
  return value;
}

export function resetGcloudVersionCache() {
  versionCache = null;
}

/** Checks an OAuth client file downloaded from Google Cloud (Desktop app or Web application). */
export function parseOAuthClient(json: string) {
  let c: { installed?: { client_id?: string; client_secret?: string }; web?: { client_id?: string; client_secret?: string } };
  try {
    c = JSON.parse(json);
  } catch {
    throw new IntegrationError('The OAuth client file is not valid JSON.', 400);
  }
  const body = c.installed ?? c.web;
  if (!body?.client_id || !body.client_secret) {
    throw new IntegrationError('This is not an OAuth client file. In Google Cloud, create an OAuth client ID of type Desktop app and download its JSON.', 400);
  }
  return { clientId: body.client_id };
}

export function saveOAuthClient(json: string | null) {
  if (json) parseOAuthClient(json);
  setSecretJson(OAUTH_CLIENT_KEY, json ? { json } : null);
}

/** Saves a person's gcloud login as the Google connection, after checking it can use Google Sheets. */
export async function importUserLogin(json: string, via: 'gcloud' | 'file', quotaProject?: string | null) {
  const creds = parseUserCredentials(json);
  const token = await userAccessToken(creds);
  const info = await tokenInfo(token.access_token);
  if (!info.canUseSheets) {
    throw new IntegrationError(
      `This Google login does not allow access to Google Sheets. Use "Sign in with Google" in the app, or run: ${loginCommand()}`,
      400,
    );
  }
  saveIntegration('google', { mode: 'user', ...creds, quotaProject: quotaProject || creds.quotaProject, account: info.email, via });
  return info.email;
}

type LoginStatus = {
  state: 'idle' | 'waiting' | 'completed' | 'failed';
  message: string | null;
  /** The Google sign-in page, for when gcloud cannot open a browser itself. Holds no secret. */
  authUrl: string | null;
  startedAt: string | null;
  /** True when sign-in cannot start (or was blocked) until a Desktop OAuth client JSON is uploaded. */
  needsClient: boolean;
};

let login: LoginStatus = { state: 'idle', message: null, authUrl: null, startedAt: null, needsClient: false };
let proc: ChildProcess | null = null;

export function gcloudLoginStatus(): LoginStatus {
  return { ...login };
}

function stop(p: ChildProcess) {
  if (process.platform === 'win32' && p.pid) spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else p.kill();
}

export function cancelGcloudLogin() {
  if (!proc) return false;
  const p = proc;
  proc = null;
  stop(p);
  login = { ...login, state: 'failed', message: 'Sign-in was cancelled.', needsClient: false };
  return true;
}

/**
 * Starts `gcloud auth application-default login`. gcloud opens the Google sign-in page in the browser of this
 * computer; when the person finishes, the saved login is imported. Poll gcloudLoginStatus() for the outcome.
 */
export function startGcloudLogin(opts: { quotaProject?: string | null; onFinished?: (ok: boolean, message: string) => void }) {
  if (proc) throw new IntegrationError('A Google sign-in is already in progress. Finish it in the browser, or cancel it.', 409);
  const client = getSecretJson<{ json: string }>(OAUTH_CLIENT_KEY);
  if (!client) {
    login = { state: 'failed', message: NEEDS_CLIENT, authUrl: null, startedAt: nowIso(), needsClient: true };
    opts.onFinished?.(false, login.message!);
    return gcloudLoginStatus();
  }
  const args = ['auth', 'application-default', 'login', `"--scopes=${LOGIN_SCOPES.join(',')}"`];
  const dir = path.join(config.dataDir, 'google');
  fs.mkdirSync(dir, { recursive: true });
  const clientFile = path.join(dir, `oauth_client_${process.pid}_${Date.now()}.json`);
  fs.writeFileSync(clientFile, client.json, { mode: 0o600 });
  args.push(`--client-id-file=${quoteArg(clientFile)}`);
  const p = runGcloud(args, { allowPrompts: true });
  proc = p;
  login = {
    state: 'waiting',
    message: 'Finish signing in to Google in the browser window that opened. If Google warns that the app is unverified, choose Advanced, then continue. That is expected for a Desktop client in testing.',
    authUrl: null,
    startedAt: nowIso(),
    needsClient: false,
  };
  let output = '';
  const onData = (d: Buffer) => {
    output += String(d);
    const url = output.match(/https:\/\/accounts\.google\.com\/\S+/)?.[0];
    if (url && proc === p) login = { ...login, authUrl: url };
  };
  p.stdout?.on('data', onData);
  p.stderr?.on('data', onData);
  const timer = setTimeout(() => {
    if (proc !== p) return;
    proc = null;
    stop(p);
    login = { ...login, state: 'failed', message: 'Sign-in timed out after 10 minutes. Try again.', needsClient: false };
    opts.onFinished?.(false, login.message!);
  }, LOGIN_TIMEOUT_MS);

  const finish = async (code: number | null, spawnError?: Error) => {
    clearTimeout(timer);
    if (clientFile) fs.rmSync(clientFile, { force: true });
    if (proc !== p) return;
    proc = null;
    if (spawnError || code !== 0) {
      const lines = output
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const reason =
        spawnError?.message ??
        lines.find((l) => /^ERROR:/.test(l)) ??
        lines.filter((l) => !/^https?:\/\//.test(l)).at(-1) ??
        `gcloud exited with code ${code}`;
      const blocked = /access_denied|app is blocked|blocked|sensitive info/i.test(output);
      login = {
        ...login,
        state: 'failed',
        needsClient: blocked,
        message: blocked
          ? `Google blocked this sign-in (${reason}). Use a Desktop OAuth client from your own Google Cloud project: enable the Sheets API, set the consent screen (add yourself as a test user), download the client JSON, upload it here, then sign in again.`
          : /not recognized|not found|ENOENT/i.test(reason)
            ? 'gcloud is not installed on this computer. Install the Google Cloud CLI and try again.'
            : `gcloud sign-in failed: ${reason}`,
      };
      opts.onFinished?.(false, login.message!);
      return;
    }
    try {
      const saved = output.match(/Credentials saved to file:\s*\[([^\]]+)\]/)?.[1];
      const file = saved && fs.existsSync(saved) ? saved : adcFile();
      const account = await importUserLogin(fs.readFileSync(file, 'utf8'), 'gcloud', opts.quotaProject);
      login = { ...login, state: 'completed', message: `Signed in to Google as ${account ?? 'your account'}.`, authUrl: null, needsClient: false };
      opts.onFinished?.(true, login.message!);
    } catch (err) {
      login = { ...login, state: 'failed', message: err instanceof Error ? err.message : String(err), authUrl: null, needsClient: false };
      opts.onFinished?.(false, login.message!);
    }
  };
  p.on('error', (err) => void finish(null, err));
  p.on('close', (code) => void finish(code));
  return gcloudLoginStatus();
}
