import { describe, expect, it } from 'vitest';
import { hostedAuthBlockReason } from '../src/auth.js';

describe('hosted operator password', () => {
  it('allows localhost without a bootstrap password', () => {
    expect(hostedAuthBlockReason('127.0.0.1', false)).toBeNull();
  });
  it('starts on a public host and only rejects a too-short bootstrap password', () => {
    expect(hostedAuthBlockReason('0.0.0.0', false)).toBeNull();
    expect(hostedAuthBlockReason('0.0.0.0', false, 'short')).toMatch(/SPI_OPERATOR_PASSWORD/);
    expect(hostedAuthBlockReason('0.0.0.0', false, 'long-enough')).toBeNull();
    expect(hostedAuthBlockReason('0.0.0.0', true)).toBeNull();
  });
});
