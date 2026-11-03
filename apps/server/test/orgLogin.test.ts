import { describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { buildLoginArgs, defaultLoginUrl, parseDeviceLogin, salesforceCliLaunch } from '../src/salesforce/orgLogin.js';

describe('Salesforce login URLs', () => {
  it('uses production and sandbox defaults', () => {
    expect(defaultLoginUrl('Production')).toBe('https://login.salesforce.com');
    expect(defaultLoginUrl('Sandbox')).toBe('https://test.salesforce.com');
  });
  it('keeps a custom My Domain and strips trailing slashes', () => {
    expect(defaultLoginUrl('Sandbox', 'https://example.my.salesforce.com/')).toBe('https://example.my.salesforce.com');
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
