import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDb, nowIso, newId } from '../db/client.js';
import { runDir } from '../config.js';

const FORMULA_PREFIX = /^[=+\-@\t\r]/;

export function csvCell(value: unknown): string {
  if (value == null) return '';
  let s = String(value);
  if (FORMULA_PREFIX.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function csvLine(values: unknown[]): string {
  return values.map(csvCell).join(',') + '\r\n';
}

export function writeCsv(filePath: string, headers: string[], rows: Iterable<unknown[]>) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, 'w');
  let count = 0;
  try {
    fs.writeSync(fd, '\uFEFF' + csvLine(headers));
    let buf = '';
    for (const row of rows) {
      buf += csvLine(row);
      count++;
      if (buf.length >= 1 << 16) {
        fs.writeSync(fd, buf);
        buf = '';
      }
    }
    if (buf) fs.writeSync(fd, buf);
  } finally {
    fs.closeSync(fd);
  }
  return verifyFile(filePath, count);
}

export function verifyFile(filePath: string, expectedRows: number) {
  const stat = fs.statSync(filePath);
  const hash = createHash('sha256');
  const stream = fs.createReadStream(filePath);
  return new Promise<{ bytes: number; sha256: string; rows: number }>((resolve, reject) => {
    stream.on('data', (c) => hash.update(c));
    stream.on('error', reject);
    stream.on('end', () => resolve({ bytes: stat.size, sha256: hash.digest('hex'), rows: expectedRows }));
  });
}

export function registerFile(
  runId: string,
  kind: string,
  filename: string,
  relPath: string,
  rowCount: number,
  bytes: number,
  sha256: string,
  category?: string,
  countExported = true,
) {
  const id = newId('fil_');
  getDb()
    .prepare(
      `INSERT INTO generated_files(id,run_id,kind,category,filename,rel_path,row_count,byte_size,sha256,verified,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,1,?)`,
    )
    .run(id, runId, kind, category ?? null, filename, relPath, rowCount, bytes, sha256, nowIso());
  if (countExported) getDb().prepare('UPDATE runs SET exported_records = exported_records + ? WHERE id = ?').run(rowCount, runId);
  return id;
}

/**
 * Returns `filename`, or `name_2.ext`, `name_3.ext`, ... so it collides neither with a file already registered
 * for the run nor with one on disk in `dir`. Comparison is case-insensitive (Windows and Excel are).
 */
export function uniqueFilename(runId: string, dir: string, filename: string, taken: Set<string> = new Set()) {
  const registered = new Set(
    (getDb().prepare('SELECT filename FROM generated_files WHERE run_id = ?').all(runId) as Array<{ filename: string }>).map((f) =>
      f.filename.toLowerCase(),
    ),
  );
  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? filename : `${stem}_${n}${ext}`;
    const lower = candidate.toLowerCase();
    if (!registered.has(lower) && !taken.has(lower) && !fs.existsSync(path.join(dir, candidate))) {
      taken.add(lower);
      return candidate;
    }
  }
}

export function runOutputDir(runId: string) {
  const dir = runDir(runId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
