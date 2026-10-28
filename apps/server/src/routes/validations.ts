import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { ACTIVE_RUN_STATUSES, validationCheckSchema } from '@spi/shared';
import { audit } from '../auth.js';
import { getDb, newId, nowIso } from '../db/client.js';
import { csvLine } from '../reports/csvSafe.js';
import { downloadHeaders, safeFilename } from '../reports/download.js';
import { runValidationCheck, summarize, validationDir } from '../validation/check.js';
import { exportValidation } from '../validation/export.js';
import { detectLayout, templateFor } from '../validation/layouts.js';
import { MAX_UPLOAD_BYTES, parseUpload } from '../validation/parseUpload.js';

function sendError(reply: FastifyReply, err: unknown, fallback = 500) {
  const status = (err as { statusCode?: number }).statusCode ?? fallback;
  return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
}

const RUN_FIELDS = `r.id, r.name, r.status, r.org_name, r.environment_label, r.finished_at, r.created_at, e.alias AS environment_alias`;

function loadValidation(id: string) {
  const v = getDb().prepare('SELECT * FROM validations WHERE id = ?').get(id) as
    | { id: string; run_id: string; status: string; sheets_json: string; mapping_json: string | null; summary_json: string | null; [k: string]: unknown }
    | undefined;
  if (!v) return null;
  const { sheets_json, mapping_json, summary_json, ...rest } = v;
  return {
    ...rest,
    sheets: JSON.parse(sheets_json),
    mapping: mapping_json ? JSON.parse(mapping_json) : null,
    summary: summary_json ? JSON.parse(summary_json) : null,
  };
}

/** Upload, map, and check a sheet of expected access against a run. Read-only toward Salesforce. */
export function registerValidationRoutes(app: FastifyInstance) {
  void app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES + 1 }, (_req, body, done) =>
      done(null, body),
    );

    scope.post('/api/validations/upload', { bodyLimit: MAX_UPLOAD_BYTES + 1 }, async (req, reply) => {
      const runId = String((req.query as { runId?: string }).runId ?? '');
      const run = getDb().prepare('SELECT id, status FROM runs WHERE id = ?').get(runId) as { id: string; status: string } | undefined;
      if (!run) return reply.code(404).send({ error: 'Choose a run to validate against.' });
      if ((ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status)) {
        return reply.code(409).send({ error: 'This run is still in progress. Wait for it to finish.' });
      }
      if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'Send the file as application/octet-stream.' });
      let original = 'upload';
      try {
        original = decodeURIComponent(String(req.headers['x-spi-filename'] ?? 'upload'));
      } catch {
        /* keep the default name */
      }
      const filename = safeFilename(original).slice(0, 200);
      try {
        const sheets = await parseUpload(req.body, filename);
        const id = newId('val_');
        const dir = validationDir(id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `source${path.extname(filename).toLowerCase()}`), req.body);
        fs.writeFileSync(path.join(dir, 'parsed.json'), JSON.stringify(sheets));
        const meta = sheets.map((s) => ({
          name: s.name,
          headers: s.headers,
          rowCount: s.rows.length,
          sample: s.rows.slice(0, 5).map((r) => r.cells),
          detected: detectLayout(s.headers, s.name),
        }));
        getDb()
          .prepare('INSERT INTO validations(id, run_id, name, source_filename, status, sheets_json, created_at) VALUES(?,?,?,?,?,?,?)')
          .run(id, runId, null, filename, 'Draft', JSON.stringify(meta), nowIso());
        audit('validation.upload', id, `${filename} (${meta.reduce((n, s) => n + s.rowCount, 0)} rows) for run ${runId}`);
        return { id, filename, sheets: meta };
      } catch (err) {
        return sendError(reply, err, 400);
      }
    });
  });

  app.post('/api/validations/:id/check', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const parsed = validationCheckSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join('; ') });
    try {
      const summary = runValidationCheck(id, parsed.data);
      audit('validation.check', id, `${summary.total} result rows`);
      return { id, summary };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/validations', async (req) => {
    const runId = (req.query as { runId?: string }).runId;
    const rows = getDb()
      .prepare(
        `SELECT v.id, v.run_id, v.name, v.source_filename, v.status, v.summary_json, v.created_at, v.checked_at, r.name AS run_name
         FROM validations v LEFT JOIN runs r ON r.id = v.run_id
         ${runId ? 'WHERE v.run_id = ?' : ''} ORDER BY v.created_at DESC LIMIT 200`,
      )
      .all(...(runId ? [runId] : [])) as Array<{ summary_json: string | null } & Record<string, unknown>>;
    return rows.map(({ summary_json, ...r }) => ({ ...r, summary: summary_json ? JSON.parse(summary_json) : null }));
  });

  app.get('/api/validations/template', async (req, reply) => {
    const q = req.query as { accessType?: string; subjectType?: string };
    try {
      const t = templateFor(String(q.accessType ?? ''), String(q.subjectType ?? ''));
      const body = '\uFEFF' + csvLine(t.headers) + csvLine(t.example);
      reply.headers(downloadHeaders('csv', t.filename, Buffer.byteLength(body)));
      return reply.send(body);
    } catch (err) {
      return sendError(reply, err, 400);
    }
  });

  app.get('/api/validations/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const v = loadValidation(id);
    if (!v) return reply.code(404).send({ error: 'Not found' });
    const q = req.query as { result?: string; accessType?: string; q?: string; page?: string; pageSize?: string };
    const where = ['validation_id = ?'];
    const params: unknown[] = [id];
    if (q.result) {
      where.push('result = ?');
      params.push(q.result);
    }
    if (q.accessType) {
      where.push('access_type = ?');
      params.push(q.accessType);
    }
    if (q.q) {
      where.push("(subject LIKE ? ESCAPE '\\' OR item LIKE ? ESCAPE '\\' OR explanation LIKE ? ESCAPE '\\')");
      const like = `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      params.push(like, like, like);
    }
    const pageSize = Math.min(500, Math.max(1, Number(q.pageSize) || 200));
    const page = Math.max(1, Number(q.page) || 1);
    const db = getDb();
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM validation_rows WHERE ${where.join(' AND ')}`).get(...params) as { n: number }).n;
    const rows = db
      .prepare(`SELECT * FROM validation_rows WHERE ${where.join(' AND ')} ORDER BY seq LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (page - 1) * pageSize);
    const run = db.prepare(`SELECT ${RUN_FIELDS} FROM runs r LEFT JOIN environments e ON e.id = r.environment_id WHERE r.id = ?`).get(v.run_id) ?? null;
    return { validation: { ...v, summary: v.status === 'Completed' ? summarize(id) : null }, run, rows, total, page, pageSize };
  });

  app.delete('/api/validations/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const db = getDb();
    const found = db.prepare('SELECT id FROM validations WHERE id = ?').get(id);
    if (!found) return reply.code(404).send({ error: 'Not found' });
    db.transaction(() => {
      db.prepare('DELETE FROM validation_rows WHERE validation_id = ?').run(id);
      db.prepare('DELETE FROM validations WHERE id = ?').run(id);
    })();
    fs.rmSync(validationDir(id), { recursive: true, force: true });
    audit('validation.delete', id);
    return { ok: true };
  });

  app.get('/api/validations/:id/export', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const format = (req.query as { format?: string }).format === 'csv' ? 'csv' : 'xlsx';
    try {
      const { file, filename } = await exportValidation(id, format);
      audit('validation.export', id, filename);
      reply.headers(downloadHeaders(format, filename, fs.statSync(file).size));
      return reply.send(fs.createReadStream(file));
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
