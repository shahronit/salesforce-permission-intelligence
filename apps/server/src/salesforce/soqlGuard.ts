const MUTATING = /\b(insert|update|delete|undelete|upsert|merge|convertlead)\b/i;

export function assertReadOnlySoql(soql: string) {
  const trimmed = soql.trim();
  if (!/^select\b/i.test(trimmed)) {
    throw new Error('Read-only gateway rejected a non-SELECT statement');
  }
  if (MUTATING.test(trimmed)) {
    throw new Error('Read-only gateway rejected a mutating SOQL statement');
  }
  return trimmed;
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function withRetry<T>(fn: () => Promise<T>, attempts = 3, baseMs = 400): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      const msg = err instanceof Error ? err.message : String(err);
      const retryable = /UNABLE_TO_LOCK|REQUEST_LIMIT|UNKNOWN_EXCEPTION|ETIMEDOUT|ECONNRESET|503|429/i.test(msg);
      if (!retryable || i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, baseMs * 2 ** i));
    }
  }
  throw last;
}
