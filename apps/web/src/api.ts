let csrf = '';

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  if (csrf && init.method && !['GET', 'HEAD'].includes(init.method)) headers.set('x-spi-csrf', csrf);
  const res = await fetch(path, { ...init, headers, credentials: 'include' });
  if (res.status === 401 && path !== '/api/auth/me' && path !== '/api/auth/status') {
    throw Object.assign(new Error('Unauthorized'), { status: 401 });
  }
  if (!res.ok) {
    let message = res.statusText;
    try {
      const body = await res.json();
      message = body.message ?? body.error ?? JSON.stringify(body);
      if (res.status === 404 && /Route .+ not found/i.test(String(message))) {
        message = 'The API server is running an older build. Stop it and run npm run dev again.';
      }
    } catch {
      /* ignore */
    }
    throw Object.assign(new Error(typeof message === 'string' ? message : 'Request failed'), { status: res.status });
  }
  if (res.headers.get('content-type')?.includes('application/json')) return res.json() as Promise<T>;
  return undefined as T;
}

/** Sends a file as the raw request body; the server reads the file name from a header. */
export function apiUpload<T>(path: string, file: File): Promise<T> {
  return api<T>(path, {
    method: 'POST',
    body: file,
    headers: { 'content-type': 'application/octet-stream', 'x-spi-filename': encodeURIComponent(file.name) },
  });
}

export function setCsrf(token: string) {
  csrf = token;
}

export async function refreshSession() {
  try {
    const me = await api<{ authenticated: boolean; csrfToken: string }>('/api/auth/me');
    setCsrf(me.csrfToken);
    return true;
  } catch {
    return false;
  }
}
