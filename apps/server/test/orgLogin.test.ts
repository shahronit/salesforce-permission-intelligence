import { describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import {
  buildLoginArgs,
  defaultLoginUrl,
  normalizeAuthorizeUrl,
  parseDeviceLogin,
  salesforceCliLaunch,
  windowsBrowserArgs,
} from '../src/salesforce/orgLogin.js';

describe('Salesforce login URLs', () => {
  it('uses production and sandbox defaults', () => {
    expect(defaultLoginUrl('Production')).toBe('https://login.salesforce.com');
    expect(defaultLoginUrl('Sandbox')).toBe('https://test.salesforce.com');
  });
  it('keeps a custom My Domain and strips trailing slashes', () => {
    expect(defaultLoginUrl('Sandbox', 'https://example.my.salesforce.com/')).toBe('https://example.my.salesforce.com');
  });
});

describe('Salesforce authorize URL', () => {
  it('forces authorization-code flow and PKCE S256 so Salesforce does not reject the response type', () => {
    const url = normalizeAuthorizeUrl(
      'https://test.salesforce.com/services/oauth2/authorize?response_type=token&client_id=PlatformCLI&code_challenge=abc&redirect_uri=http://localhost:1717/OauthRedirect',
    );
    const parsed = new URL(url);
    expect(parsed.searchParams.get('response_type')).toBe('code');
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsed.searchParams.get('client_id')).toBe('PlatformCLI');
  });

  it('keeps OAuth query ampersands intact when launching the Windows browser', () => {
    const url =
      'https://test.salesforce.com/services/oauth2/authorize?response_type=code&client_id=PlatformCLI&redirect_uri=http://localhost:1717/OauthRedirect';
    expect(windowsBrowserArgs(url)).toEqual(['url.dll,FileProtocolHandler', url]);
  });
});

describe('headless Salesforce login', () => {
  it('adds the device-code flag only for hosted login', () => {
    expect(buildLoginArgs('tnsiSandbox', 'https://test.salesforce.com', false)).not.toContain('--device-code');
    expect(buildLoginArgs('tnsiSandbox', 'https://test.salesforce.com', true)).toContain('--device-code');
  });
  it('prefers the local Salesforce CLI entry file when it is installed', () => {
    const launch = salesforceCliLaunch(config.repoRoot);
    expect(launch.prefix.length === 0 || launch.command.includes('node')).toBe(true);
  });
  it('reads the verification URL and user code from CLI output', () => {
    const parsed = parseDeviceLogin(
      'Open https://login.salesforce.com/setup/connect?user_code=ABCD-EFGH in a browser.\nEnter code: ABCD-EFGH',
    );
    expect(parsed.verificationUrl).toContain('https://login.salesforce.com/setup/connect');
    expect(parsed.userCode).toBe('ABCD-EFGH');
  });
});
