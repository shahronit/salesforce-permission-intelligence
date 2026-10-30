export class IntegrationError extends Error {
  constructor(
    message: string,
    public statusCode = 502,
  ) {
    super(message);
  }
}

/** fetch with a timeout. Errors carry the service's message, never request headers or tokens. */
export async function request(service: string, url: string, init: RequestInit = {}, timeoutMs = 60_000): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const reason = err instanceof Error && err.name === 'TimeoutError' ? 'timed out' : err instanceof Error ? err.message : String(err);
    throw new IntegrationError(`${service} could not be reached: ${reason}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let detail = text.slice(0, 300);
    try {
      const j = JSON.parse(text) as Record<string, unknown>;
      const e = j.error as Record<string, unknown> | string | undefined;
      detail =
        (j.errorMessages as string[] | undefined)?.join('; ') ||
        (typeof e === 'object' && e ? String(e.message ?? '') : '') ||
        String(j.error_description ?? '') ||
        (typeof e === 'string' ? e : '') ||
        String(j.message ?? '') ||
        detail;
    } catch {
      /* not JSON */
    }
    const hint =
      res.status === 401
        ? ' Check the saved credentials.'
        : res.status === 403
          ? ' The account does not have access to this resource.'
          : res.status === 404
            ? ' Check the address, and that the file is shared with the integration account.'
            : '';
    throw new IntegrationError(`${service} returned ${res.status}${detail ? `: ${detail}` : ''}.${hint}`, res.status === 404 ? 404 : 502);
  }
  return res;
}

export async function requestJson<T>(service: string, url: string, init: RequestInit = {}, timeoutMs?: number): Promise<T> {
  const res = await request(service, url, init, timeoutMs);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}
