import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  matrixLinkSchema,
  matrixRunSchema,
  runConfigSchema,
  sheetOrgMismatch,
  type AppScope,
  type MatrixLinkInput,
  type MatrixSourceKind,
  type OrgMatrixTabId,
  type SheetOrgHint,
} from '@spi/shared';
import { audit } from '../auth.js';
import { ownedSql, requestUserId } from '../owner.js';
import { getDb, newId, nowIso } from '../db/client.js';
import { JiraClient } from '../integrations/jira.js';
import { getIntegration } from '../integrations/store.js';
import { pollJiraOnce } from '../matrix/poller.js';
import { readSheetOrg } from '../matrix/sheetOrg.js';
import { loadUpload, matrixDir, saveUpload, sourceFor, sourceKindForUrl, type SourceRead } from '../matrix/sources.js';
import { createSync, enqueueSync, prepareSheets, type LinkRow } from '../matrix/syncJob.js';
import { detectWide } from '../matrix/wideLayout.js';
import { AccessModel } from '../matrix/accessModel.js';
import { blockItems, detectBlocks, matchItem, suggestBlocks } from '../matrix/blockLayout.js';
import { downloadHeaders, safeFilename } from '../reports/download.js';
import { summarize, validationDir } from '../validation/check.js';
import { detectLayout } from '../validation/layouts.js';
import { headerRowCandidates, MAX_UPLOAD_BYTES, readRawTabs, sheetFromGrid, type ParsedSheet } from '../validation/parseUpload.js';

function sendError(reply: FastifyReply, err: unknown, fallback = 500) {
  const status = (err as { statusCode?: number }).statusCode ?? fallback;
  return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
}

function parsedTabs(read: SourceRead) {
  return read.tabs.map((t) => sheetFromGrid(t.name, t.grid)).filter((s): s is ParsedSheet => Boolean(s));
}

function emptySheet(name: string): ParsedSheet {
  return { name, headers: [], rows: [] };
}

function blockMeta(grid: string[][]) {
  const t = detectBlocks(grid);
  if (!t) return null;
  return {
    headingRow: t.headingRow + 1,
    blockCount: t.blocks.length,
    hasApiColumn: t.apiCol >= 0,
    labelRows: t.labelRows,
    suggestion: suggestBlocks(grid),
    items: blockItems(grid, t)
      .slice(0, 1000)
      .map((i) => ({ name: i.name, api: i.api })),
  };
}

function sheetMeta(read: SourceRead) {
  return read.tabs.map((t) => {
    const blocks = blockMeta(t.grid);
    const fallback = sheetFromGrid(t.name, t.grid) ?? emptySheet(t.name);
    let best = {
      sheet: fallback,
      detected: blocks ? null : fallback.headers.length ? detectLayout(fallback.headers, fallback.name) : null,
      wide: null as ReturnType<typeof detectWide>,
      score: 0,
    };
    if (!blocks) {
      const starts = new Set<number | undefined>([undefined, ...headerRowCandidates(t.grid)]);
      for (const start of starts) {
        const s = (start == null ? fallback : sheetFromGrid(t.name, t.grid, start)) ?? emptySheet(t.name);
        if (!s.headers.length) continue;
        const detected = detectLayout(s.headers, s.name);
        const wide = detected ? null : detectWide(s);
        const score = (detected ? 20 : 0) + (wide?.subjectColumns.length ?? 0) + (wide?.subjectsAsRows ? 8 : 0);
        if (score > best.score) best = { sheet: s, detected, wide, score };
      }
    }
    const s = best.sheet;
    return {
      name: t.name,
      headers: s.headers,
      rowCount: s.rows.length,
      sample: s.rows.slice(0, 5).map((r) => r.cells),
      detected: best.detected,
      wide: blocks || best.detected ? null : best.wide,
      blocks,
    };
  });
}

function uploadName(ref: string) {
  try {
    return loadUpload(ref).filename;
  } catch {
    return null;
  }
}

function linkView(
  l: LinkRow & {
    created_at: string;
    updated_at: string;
    last_synced_at: string | null;
    env_alias?: string | null;
    env_label?: string | null;
    env_org_id?: string | null;
    env_org_name?: string | null;
  },
) {
  const stored = JSON.parse(l.run_config_json) as {
    scopeFromRunId: string | null;
    config: { scope?: { users?: unknown[]; app?: AppScope | null } | null; categories?: string[] };
    sheetOrg?: SheetOrgHint;
    addMissingRows?: boolean;
    addMissingTabs?: OrgMatrixTabId[];
  };
  const scope = stored.config.scope;
  return {
    id: l.id,
    name: l.name,
    sourceKind: l.source_kind,
    sourceRef: l.source_ref,
    sourceTitle: l.source_title || (l.source_kind.startsWith('upload') ? uploadName(l.source_ref) : null),
    environmentId: l.environment_id,
    environmentAlias: l.env_alias ?? null,
    environmentLabel: l.env_label ?? null,
    scopeFromRunId: stored.scopeFromRunId,
    scopeSummary: scope
      ? [scope.users?.length ? `${scope.users.length} user(s)` : null, scope.app?.label ? `app ${scope.app.label}` : null].filter(Boolean).join(', ') || 'Scoped run'
      : 'Whole org',
    categories: stored.config.categories?.length ?? null,
    app: scope?.app ?? null,
    addMissingRows: stored.addMissingRows ?? true,
    addMissingTabs: stored.addMissingTabs ?? [],
    sheets: JSON.parse(l.sheets_json),
    jiraJql: l.jira_jql ?? '',
    triggerStatus: l.trigger_status,
    allowedMovers: JSON.parse(l.allowed_movers_json) as string[],
    commentOnTicket: Boolean(l.comment_on_ticket),
    enabled: Boolean(l.enabled),
    createdAt: l.created_at,
    lastSyncedAt: l.last_synced_at,
    orgWarning: sheetOrgMismatch(stored.sheetOrg, {
      verified_org_id: l.env_org_id,
      org_name: l.env_org_name,
      alias: l.env_alias,
      label: l.env_label,
    }),
  };
}

const LINK_SELECT = `SELECT l.*, e.alias AS env_alias, e.label AS env_label, e.verified_org_id AS env_org_id, e.org_name AS env_org_name FROM matrix_links l LEFT JOIN environments e ON e.id = l.environment_id`;

function getLink(id: string) {
  return getDb().prepare(`${LINK_SELECT} WHERE l.id = ?`).get(id) as Parameters<typeof linkView>[0] | undefined;
}

function syncView(s: Record<string, unknown> & { output_json: string | null }) {
  const { output_json, ...rest } = s;
  const output = output_json ? (JSON.parse(output_json) as Record<string, unknown>) : null;
  if (output) delete output.file;
  return { ...rest, output };
}

/** Checks a link against the live sheet and returns what to store, or throws with every problem found. */
async function validateLink(body: MatrixLinkInput) {
  const db = getDb();
  if (!db.prepare('SELECT id FROM environments WHERE id = ?').get(body.environmentId)) {
    throw Object.assign(new Error('Choose an org connection.'), { statusCode: 400 });
  }
  let base: Record<string, unknown> = {};
  if (body.scopeFromRunId) {
    const run = db.prepare('SELECT config_json, environment_id FROM runs WHERE id = ?').get(body.scopeFromRunId) as { config_json: string; environment_id: string } | undefined;
    if (!run) throw Object.assign(new Error('The run to copy the scope from was not found.'), { statusCode: 400 });
    if (run.environment_id !== body.environmentId) {
      throw Object.assign(new Error('Copy the scope from a run of the same org; user and permission set IDs differ between orgs.'), { statusCode: 400 });
    }
    base = JSON.parse(run.config_json);
  }
  const merged = { ...base, environmentIds: [body.environmentId], compareEnvironments: false } as Record<string, unknown>;
  if (body.app) {
    const prev = (merged.scope as Record<string, unknown> | null | undefined) ?? {
      orgId: null,
      userIds: [],
      users: [],
      permissionSetIds: [],
      permissionSetNames: [],
      profileNames: [],
    };
    merged.scope = { ...prev, app: body.app };
  }
  const config = runConfigSchema.parse(merged);
  const expected: MatrixSourceKind[] = body.sourceKind.startsWith('upload') ? ['upload_xlsx', 'upload_csv'] : [sourceKindForUrl(body.sourceRef)];
  if (!expected.includes(body.sourceKind)) throw Object.assign(new Error('The source type does not match the link.'), { statusCode: 400 });
  const read = await sourceFor(body.sourceKind, body.sourceRef).read();
  const { problems, longCfgs, blockCfgs } = prepareSheets(parsedTabs(read), body.sheets, read.tabs);
  if (problems.length) throw Object.assign(new Error(problems.join('. ')), { statusCode: 400 });
  if (!longCfgs.length && !blockCfgs.length) throw Object.assign(new Error('Include at least one tab.'), { statusCode: 400 });
  const sheetOrg = readSheetOrg(read.tabs);
  return {
    runConfig: JSON.stringify({
      scopeFromRunId: body.scopeFromRunId ?? null,
      config,
      sheetOrg,
      addMissingRows: body.addMissingRows,
      addMissingTabs: body.addMissingTabs,
    }),
    title: body.sourceTitle || read.title,
  };
}

function zodError(issues: Array<{ path: (string | number)[]; message: string }>) {
  return issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');
}

/** Security matrix links, Jira-triggered syncs, and their history. Salesforce is only read. */
export function registerMatrixRoutes(app: FastifyInstance) {
  void app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES + 1 }, (_req, body, done) => done(null, body));

    scope.post('/api/matrix/preview/upload', { bodyLimit: MAX_UPLOAD_BYTES + 1 }, async (req, reply) => {
      if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'Send the file as application/octet-stream.' });
      let original = 'upload';
      try {
        original = decodeURIComponent(String(req.headers['x-spi-filename'] ?? 'upload'));
      } catch {
        /* keep the default name */
      }
      const filename = safeFilename(original).slice(0, 200);
      try {
        const tabs = await readRawTabs(req.body, filename);
        if (!tabs.some((t) => t.grid.some((row) => row.some(Boolean)))) {
          return reply.code(400).send({ error: 'No rows were found in the file.' });
        }
        const id = saveUpload(req.body, filename);
        const kind: MatrixSourceKind = /\.(csv|txt)$/i.test(filename) ? 'upload_csv' : 'upload_xlsx';
        const read = { title: filename, tabs };
        audit('matrix.preview', id, filename);
        return { sourceKind: kind, sourceRef: id, title: filename, sheets: sheetMeta(read), sheetOrg: readSheetOrg(tabs) };
      } catch (err) {
        return sendError(reply, err, 400);
      }
    });
  });

  app.post('/api/matrix/preview', async (req, reply) => {
    const url = String((req.body as { url?: string } | null)?.url ?? '').trim();
    if (!/^https:\/\//i.test(url) || url.length > 2000) return reply.code(400).send({ error: 'Paste the https:// link of the sheet.' });
    try {
      const kind = sourceKindForUrl(url);
      const read = await sourceFor(kind, url).read();
      audit('matrix.preview', kind, read.title);
      return { sourceKind: kind, sourceRef: url, title: read.title, sheets: sheetMeta(read), sheetOrg: readSheetOrg(read.tabs) };
    } catch (err) {
      return sendError(reply, err, 502);
    }
  });

  /** How the rows of an object level access matrix match objects, using the org's latest completed run. */
  app.post('/api/matrix/preview/row-matches', async (req, reply) => {
    const body = (req.body ?? {}) as { environmentId?: unknown; items?: unknown };
    const environmentId = typeof body.environmentId === 'string' ? body.environmentId : '';
    const items = Array.isArray(body.items) ? (body.items as Array<{ name?: unknown; api?: unknown; override?: unknown }>).slice(0, 1000) : [];
    const run = getDb()
      .prepare(`SELECT id, name, finished_at FROM runs WHERE environment_id = ? AND status LIKE 'Completed%' ORDER BY finished_at DESC LIMIT 1`)
      .get(environmentId) as { id: string; name: string | null; finished_at: string | null } | undefined;
    if (!run) return reply.code(404).send({ error: 'This org has no completed run yet; rows are matched when the first sync runs.' });
    const model = new AccessModel(run.id);
    return {
      run: { id: run.id, name: run.name, finishedAt: run.finished_at },
      matches: items.map((i) => {
        const name = String(i.name ?? '').slice(0, 300);
        const override = typeof i.override === 'string' ? i.override.slice(0, 300) : undefined;
        if (override === '') return { name, target: null, label: null, note: 'Skipped' };
        const m = matchItem(model, name, String(i.api ?? '').slice(0, 300), override || undefined);
        return m
          ? {
              name,
              target: `${m.object}${m.recordType ? `.${m.recordType.developerName}` : ''}`,
              label: `${m.object}${m.recordType ? ` - ${m.recordType.label}` : ''}`,
              known: Boolean(model.objectName(m.object)),
              note: m.note,
            }
          : { name, target: null, label: null, note: 'No matching object in the run' };
      }),
    };
  });

  app.get('/api/matrix/links', async (req) => {
    const own = ownedSql(req, 'l.user_id');
    return (getDb().prepare(`${LINK_SELECT} WHERE 1=1${own.sql} ORDER BY l.created_at DESC`).all(...own.params) as Parameters<typeof linkView>[0][]).map(linkView);
  });

  app.get('/api/matrix/links/:id', async (req, reply) => {
    const l = getLink((req.params as { id: string }).id);
    return l ? linkView(l) : reply.code(404).send({ error: 'Not found' });
  });

  app.get('/api/matrix/links/:id/source', async (req, reply) => {
    const l = getLink((req.params as { id: string }).id);
    if (!l) return reply.code(404).send({ error: 'Not found' });
    try {
      const read = await sourceFor(l.source_kind, l.source_ref).read();
      return {
        sourceKind: l.source_kind,
        sourceRef: l.source_ref,
        title: read.title || l.source_title || l.name,
        sheets: sheetMeta(read),
        sheetOrg: readSheetOrg(read.tabs),
      };
    } catch (err) {
      return sendError(reply, err, 400);
    }
  });

  app.post('/api/matrix/links', async (req, reply) => {
    const parsed = matrixLinkSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: zodError(parsed.error.issues) });
    try {
      const b = parsed.data;
      const { runConfig, title } = await validateLink(b);
      const id = newId('mxl_');
      getDb()
        .prepare(
          `INSERT INTO matrix_links(id, name, source_kind, source_ref, source_title, environment_id, run_config_json, sheets_json, jira_jql, trigger_status,
             allowed_movers_json, comment_on_ticket, enabled, created_at, updated_at, user_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(id, b.name, b.sourceKind, b.sourceRef, title, b.environmentId, runConfig, JSON.stringify(b.sheets), b.jiraJql, b.triggerStatus,
          JSON.stringify(b.allowedMovers), b.commentOnTicket ? 1 : 0, b.enabled ? 1 : 0, nowIso(), nowIso(), requestUserId(req));
      audit('matrix.link_create', id, `${b.name} (${b.sourceKind})`);
      return linkView(getLink(id)!);
    } catch (err) {
      return sendError(reply, err, 400);
    }
  });

  app.put('/api/matrix/links/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const prev = getLink(id);
    if (!prev) return reply.code(404).send({ error: 'Not found' });
    const parsed = matrixLinkSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: zodError(parsed.error.issues) });
    try {
      const b = parsed.data;
      const { runConfig, title } = await validateLink(b);
      getDb()
        .prepare(
          `UPDATE matrix_links SET name = ?, source_kind = ?, source_ref = ?, source_title = ?, environment_id = ?, run_config_json = ?, sheets_json = ?,
             jira_jql = ?, trigger_status = ?, allowed_movers_json = ?, comment_on_ticket = ?, enabled = ?, updated_at = ? WHERE id = ?`,
        )
        .run(b.name, b.sourceKind, b.sourceRef, title, b.environmentId, runConfig, JSON.stringify(b.sheets), b.jiraJql, b.triggerStatus,
          JSON.stringify(b.allowedMovers), b.commentOnTicket ? 1 : 0, b.enabled ? 1 : 0, nowIso(), id);
      if (prev.source_kind.startsWith('upload') && prev.source_ref !== b.sourceRef) {
        const stillUsed = getDb().prepare('SELECT 1 FROM matrix_links WHERE source_ref = ? AND id != ?').get(prev.source_ref, id);
        if (!stillUsed) fs.rmSync(matrixDir('uploads', path.basename(prev.source_ref)), { recursive: true, force: true });
      }
      audit('matrix.link_update', id, b.name);
      return linkView(getLink(id)!);
    } catch (err) {
      return sendError(reply, err, 400);
    }
  });

  app.patch('/api/matrix/links/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!getLink(id)) return reply.code(404).send({ error: 'Not found' });
    const enabled = (req.body as { enabled?: unknown } | null)?.enabled;
    if (typeof enabled !== 'boolean') return reply.code(400).send({ error: 'Send { enabled: true | false }.' });
    getDb().prepare('UPDATE matrix_links SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, nowIso(), id);
    audit('matrix.link_update', id, enabled ? 'enabled' : 'disabled');
    return linkView(getLink(id)!);
  });

  app.delete('/api/matrix/links/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const link = getLink(id);
    if (!link) return reply.code(404).send({ error: 'Not found' });
    const db = getDb();
    const syncs = db.prepare('SELECT id, validation_id FROM matrix_syncs WHERE link_id = ?').all(id) as Array<{ id: string; validation_id: string | null }>;
    const validations = syncs.map((s) => s.validation_id).filter((v): v is string => Boolean(v));
    db.transaction(() => {
      for (const v of validations) {
        db.prepare('DELETE FROM validation_rows WHERE validation_id = ?').run(v);
        db.prepare('DELETE FROM validations WHERE id = ?').run(v);
      }
      db.prepare('DELETE FROM matrix_syncs WHERE link_id = ?').run(id);
      db.prepare('DELETE FROM matrix_links WHERE id = ?').run(id);
    })();
    for (const s of syncs) fs.rmSync(matrixDir('syncs', s.id), { recursive: true, force: true });
    for (const v of validations) fs.rmSync(validationDir(v), { recursive: true, force: true });
    if (link.source_kind.startsWith('upload') && !db.prepare('SELECT 1 FROM matrix_links WHERE source_ref = ?').get(link.source_ref)) {
      fs.rmSync(matrixDir('uploads', path.basename(link.source_ref)), { recursive: true, force: true });
    }
    audit('matrix.link_delete', id, link.name);
    return { ok: true };
  });

  app.post('/api/matrix/links/:id/run', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const link = getLink(id);
    if (!link) return reply.code(404).send({ error: 'Not found' });
    const parsed = matrixRunSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: zodError(parsed.error.issues) });
    const { ticketKey, runId } = parsed.data;
    if (runId) {
      const run = getDb().prepare('SELECT status, environment_id FROM runs WHERE id = ?').get(runId) as { status: string; environment_id: string } | undefined;
      if (!run?.status.startsWith('Completed')) return reply.code(400).send({ error: 'Choose a completed run.' });
      if (run.environment_id !== link.environment_id) return reply.code(400).send({ error: "Choose a run of this link's org." });
    }
    const jira = getIntegration('jira');
    const summary = ticketKey && jira ? await new JiraClient(jira).issueSummary(ticketKey) : null;
    const syncId = createSync(link, { key: ticketKey, summary, movedBy: 'Manual run', transitionedAt: nowIso() }, 'manual', runId ?? null);
    if (!syncId) return reply.code(409).send({ error: 'A sync for this ticket was just started.' });
    audit('matrix.run', syncId, `${ticketKey ? `${ticketKey} for ` : ''}${link.name}${runId ? ` using run ${runId}` : ''}`);
    void enqueueSync(syncId);
    return { id: syncId };
  });

  app.post('/api/matrix/poll-now', async (_req, reply) => {
    if (!getIntegration('jira')) return reply.code(400).send({ error: 'Connect Jira first.' });
    const result = await pollJiraOnce();
    audit('matrix.poll', 'jira', `${result.found} move(s), ${result.queued.length} queued${result.errors.length ? `, ${result.errors.length} error(s)` : ''}`);
    return result;
  });

  app.get('/api/matrix/syncs', async (req) => {
    const linkId = (req.query as { linkId?: string }).linkId;
    const rows = getDb()
      .prepare(
        `SELECT s.*, l.name AS link_name, l.source_kind, r.name AS run_name FROM matrix_syncs s
         LEFT JOIN matrix_links l ON l.id = s.link_id LEFT JOIN runs r ON r.id = s.run_id
         ${linkId ? 'WHERE s.link_id = ?' : ''} ORDER BY s.created_at DESC LIMIT 200`,
      )
      .all(...(linkId ? [linkId] : [])) as Array<Record<string, unknown> & { output_json: string | null }>;
    return rows.map(syncView);
  });

  app.get('/api/matrix/syncs/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const row = getDb()
      .prepare(
        `SELECT s.*, l.name AS link_name, l.source_kind, r.name AS run_name FROM matrix_syncs s
         LEFT JOIN matrix_links l ON l.id = s.link_id LEFT JOIN runs r ON r.id = s.run_id WHERE s.id = ?`,
      )
      .get(id) as (Record<string, unknown> & { output_json: string | null; validation_id: string | null; status: string }) | undefined;
    if (!row) return reply.code(404).send({ error: 'Not found' });
    const v = row.validation_id ? (getDb().prepare('SELECT status FROM validations WHERE id = ?').get(row.validation_id) as { status: string } | undefined) : undefined;
    return { ...syncView(row), summary: v?.status === 'Completed' ? summarize(row.validation_id!) : null };
  });

  app.post('/api/matrix/syncs/:id/retry', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const row = getDb().prepare('SELECT status FROM matrix_syncs WHERE id = ?').get(id) as { status: string } | undefined;
    if (!row) return reply.code(404).send({ error: 'Not found' });
    if (row.status !== 'Failed') return reply.code(409).send({ error: 'Only failed syncs can be retried.' });
    getDb()
      .prepare(`UPDATE matrix_syncs SET status = 'Queued', stage = 'Waiting to start', error = NULL, run_id = NULL, validation_id = NULL, output_json = NULL, finished_at = NULL WHERE id = ?`)
      .run(id);
    audit('matrix.retry', id);
    void enqueueSync(id);
    return { ok: true };
  });

  app.get('/api/matrix/syncs/:id/download', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const row = getDb().prepare('SELECT output_json FROM matrix_syncs WHERE id = ?').get(id) as { output_json: string | null } | undefined;
    const out = row?.output_json ? (JSON.parse(row.output_json) as { file?: string | null; filename?: string | null }) : null;
    const dir = path.resolve(matrixDir('syncs', id));
    if (!out?.file || !out.filename || !path.resolve(out.file).startsWith(dir + path.sep) || !fs.existsSync(out.file)) {
      return reply.code(404).send({ error: 'No file to download for this sync.' });
    }
    audit('matrix.download', id, out.filename);
    const ext = path.extname(out.filename).slice(1).toLowerCase();
    const kind = ext === 'csv' || ext === 'txt' ? 'csv' : 'xlsx';
    reply.headers(downloadHeaders(kind, out.filename, fs.statSync(out.file).size));
    return reply.send(fs.createReadStream(out.file));
  });
}
