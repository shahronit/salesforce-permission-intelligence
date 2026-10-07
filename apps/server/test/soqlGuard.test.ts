import { describe, expect, it } from 'vitest';
import { assertReadOnlySoql } from '../src/salesforce/soqlGuard.js';
import { assertNoWriteApi } from '../src/salesforce/gateway.js';
import { createFixtureGateway } from '../src/salesforce/fixtureGateway.js';
import { csvCell } from '../src/reports/csvSafe.js';

describe('read-only SOQL guard', () => {
  it('accepts SELECT', () => {
    expect(assertReadOnlySoql('SELECT Id FROM Account')).toMatch(/^SELECT/i);
  });
  it('rejects DML', () => {
    expect(() => assertReadOnlySoql('DELETE FROM Account')).toThrow(/non-SELECT/);
    expect(() => assertReadOnlySoql("SELECT Id FROM Account WHERE Name = 'x' UPDATE")).toThrow(/mutating/);
  });
});

describe('gateway surface', () => {
  it('exposes no write methods', () => {
    expect(() => assertNoWriteApi(createFixtureGateway())).not.toThrow();
    expect(() => assertNoWriteApi({ create: () => undefined })).toThrow(/must not expose create/);
  });
});

describe('CSV formula safety', () => {
  it('prefixes formula-like cells', () => {
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('+cmd')).toBe("'+cmd");
    expect(csvCell('Account')).toBe('Account');
    expect(csvCell('a,b')).toBe('"a,b"');
  });
});
