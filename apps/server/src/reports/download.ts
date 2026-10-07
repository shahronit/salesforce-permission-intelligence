import path from 'node:path';

const CONTENT_TYPES: Record<string, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv; charset=utf-8',
  zip: 'application/zip',
};

export function contentTypeFor(kind: string, filename: string): string {
  const ext = path.extname(filename).slice(1).toLowerCase();
  return CONTENT_TYPES[kind] ?? CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

export function safeFilename(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/'));
  const cleaned = base.replace(/[\u0000-\u001f\u007f"<>:|?*\\/]/g, '_').replace(/^\.+/, '').trim();
  return cleaned || 'download';
}

/** RFC 6266 attachment header with an ASCII fallback and an RFC 5987 UTF-8 filename. */
export function contentDisposition(name: string): string {
  const safe = safeFilename(name);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/[%;]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function downloadHeaders(kind: string, filename: string, size?: number): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': contentTypeFor(kind, filename),
    'Content-Disposition': contentDisposition(filename),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (size != null) headers['Content-Length'] = String(size);
  return headers;
}
