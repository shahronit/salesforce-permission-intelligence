import { describe, expect, it } from 'vitest';
import { hostedAuthBlockReason } from '../src/auth.js';

describe('hosted operator password', () => {
  it('allows localhost without a bootstrap password', () => {
    expect(hostedAuthBlockReason('127.0.0.1', false)).toBeNull();
  });
  it('blocks a public bind until a password exists or is provided', () => {
    expect(hostedAuthBlockReason('0.0.0.0', false)).toMatch(/SPI_OPERATOR_PASSWORD/);
    expect(hostedAuthBlockReason('0.0.0.0', false, 'short')).toMatch(/SPI_OPERATOR_PASSWORD/);
    expect(hostedAuthBlockReason('0.0.0.0', false, 'long-enough')).toBeNull();
    expect(hostedAuthBlockReason('0.0.0.0', true)).toBeNull();
  });
});
