import type { FastifyInstance } from 'fastify';
import {
  EXTRACTION_CATEGORIES,
  STAGES,
  columnLabels,
  comparisonCreateSchema,
  exportRequestSchema,
  personaSchema,
  runConfigSchema,
  runNameSchema,
  scheduleSchema,
} from '@spi/shared';
import { getDb, nowIso, newId } from '../db/client.js';
import { audit } from '../auth.js';
import { ownedSql, requestUserId } from '../owner.js';
import { buildCapabilityReport, getGateway } from '../salesforce/gateway.js';
import { getConnectJob, saveVerifiedEnvironment, startWebLogin } from '../salesforce/orgLogin.js';
import { getAppScope, getUserPermissionSets, getUserPublicGroups, listApps, searchUsers } from '../salesforce/scopeLookups.js';
import { createRun, newBatchId, requestCancel } from '../jobs/runner.js';
import { getRunScope } from '../jobs/scope.js';
import { startSchedule, stopSchedule } from '../scheduler.js';
import { compareRuns, comparisonSummary } from '../analysis/comparison.js';
import { config, runDir } from '../config.js';
import { csvLine } from '../reports/csvSafe.js';
import { exportComparison } from '../reports/comparisonExport.js';
import { downloadHeaders } from '../reports/download.js';
import { generateCustomExport } from '../reports/generate.js';
import { pagedRows, tableColumns } from '../reports/rows.js';
import { exportableSheets } from '../reports/sheets.js';
import { registerValidationRoutes } from './validations.js';
import { registerIntegrationRoutes } from './integrations.js';
import { registerMatrixRoutes } from './matrix.js';
import { buildSecurityMatrix, MATRIX_TABS, type MatrixTab } from '../matrix/matrixWorkbook.js';
import path from 'node:path';
import fs from 'node:fs';
import { Readable } from 'node:stream';

export function registerRoutes(app: FastifyInstance) {
  registerValidationRoutes(app);
  registerIntegrationRoutes(app);
  registerMatrixRoutes(app);

  app.get('/api/health', async () => ({
    ok: true,
    fixture: config.gateway === 'fixture' || config.isTest,
    headless: config.headless,
    features: ['connect', 'import', 'scope'],
  }));

  app.get('/api/capabilities', async () => buildCapabilityReport());

  app.get('/api/environments', async (req) => {
    const own = ownedSql(req);
    return getDb().prepare(`SELECT * FROM environments WHERE 1=1${own.sql} ORDER BY created_at`).all(...own.params);
  });

  app.get('/api/environments/cli-orgs', async () => {
    const gw = await getGateway();
    return gw.listCliOrgs();
  });

  app.post('/api/environments', async (req, reply) => {
    const body = req.body as { alias?: string; label?: string };
    if (!body?.alias) return reply.code(400).send({ error: 'alias is required' });
    const existing = getDb().prepare('SELECT id FROM environments WHERE alias = ?').get(body.alias) as { id: string } | undefined;
    if (existing) return { id: existing.id, alreadyPresent: true };
    const id = newId('env_');
    getDb()
      .prepare(
        `INSERT INTO environments(id,alias,label,status,created_at,user_id) VALUES(?,?,?,?,?,?)`,
      )
      .run(id, body.alias, body.label ?? 'Unknown', 'Unknown', nowIso(), requestUserId(req));
    audit('environment.create', id, body.alias);
    return { id };
  });

  app.post('/api/environments/connect', async (req, reply) => {
    const body = req.body as { alias?: string; label?: string; loginUrl?: string };
    if (!body?.alias) return reply.code(400).send({ error: 'alias is required' });
    try {
      return await startWebLogin({
        alias: body.alias,
        label: body.label ?? 'Sandbox',
        loginUrl: body.loginUrl,
      });
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/environments/connect/:id', async (req, reply) => {
    const job = getConnectJob((req.params as { id: string }).id);
    if (!job) return reply.code(404).send({ error: 'Login job not found' });
    return job;
  });

  app.post('/api/environments/import', async (req, reply) => {
    const body = req.body as { alias?: string; label?: string };
    if (!body?.alias) return reply.code(400).send({ error: 'alias is required' });
    try {
      const saved = await saveVerifiedEnvironment(body.alias, body.label ?? 'Unknown');
      return saved;
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/environments/:id/test', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const env = getDb().prepare('SELECT * FROM environments WHERE id = ?').get(id) as { id: string; alias: string; label: string } | undefined;
    if (!env) return reply.code(404).send({ error: 'Not found' });
    try {
      const gw = await getGateway();
      const identity = await gw.verifyOrg(env.alias);
      const classified = identity.isSandbox ? 'Sandbox' : 'Production';
      const warning =
        env.label !== 'Unknown' && env.label !== classified
          ? `Label ${env.label} does not match verified ${classified}`
          : null;
      getDb()
        .prepare(
          `UPDATE environments SET verified_org_id=?, org_name=?, instance_url=?, instance_name=?, organization_type=?,
           api_version=?, is_sandbox=?, username=?, last_validated_at=?, status=?, label=?, capabilities_json=? WHERE id=?`,
        )
        .run(
          identity.orgId,
          identity.name,
          identity.instanceUrl,
          identity.instanceName,
          identity.organizationType,
          identity.apiVersion,
          identity.isSandbox ? 1 : 0,
          identity.username,
          nowIso(),
          'Connected',
          classified,
          JSON.stringify(await buildCapabilityReport(env.alias)),
          id,
        );
      audit('environment.test', id, identity.orgId);
      return { identity, classified, warning };
    } catch (err) {
      getDb().prepare('UPDATE environments SET status=?, last_validated_at=? WHERE id=?').run('Disconnected', nowIso(), id);
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  const scopeLookup = async (
    req: { params: unknown },
    reply: { code(n: number): { send(b: unknown): unknown } },
    fn: (alias: string, envId: string) => Promise<unknown>,
  ) => {
    const envId = (req.params as { id: string }).id;
    const env = getDb().prepare('SELECT id, alias FROM environments WHERE id = ?').get(envId) as
      | { id: string; alias: string }
      | undefined;
    if (!env) return reply.code(404).send({ error: 'Environment not found' });
    try {
      return await fn(env.alias, env.id);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 502;
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(status).send({ error: message, status: status === 502 ? 'Inaccessible' : 'Failed' });
    }
  };

  app.get('/api/environments/:id/users/search', async (req, reply) =>
    scopeLookup(req, reply, async (alias, envId) => {
      const q = req.query as { q?: string; includeInactive?: string };
      const users = await searchUsers(await getGateway(), alias, q.q ?? '', q.includeInactive === 'true');
      audit('scope.user_search', envId, `${users.length} result(s)`);
      return { users };
    }),
  );

  app.get('/api/environments/:id/users/permission-sets', async (req, reply) =>
    scopeLookup(req, reply, async (alias, envId) => {
      const raw = (req.query as { userIds?: string }).userIds ?? '';
      const userIds = raw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200);
      if (!userIds.length) throw Object.assign(new Error('Select at least one user'), { statusCode: 400 });
      const result = await getUserPermissionSets(await getGateway(), alias, userIds);
      audit('scope.user_permission_sets', envId, `${userIds.length} user(s)`);
      return result;
    }),
  );

  app.get('/api/environments/:id/users/public-groups', async (req, reply) =>
    scopeLookup(req, reply, async (alias, envId) => {
      const raw = (req.query as { userIds?: string }).userIds ?? '';
      const userIds = raw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200);
      if (!userIds.length) throw Object.assign(new Error('Select at least one user'), { statusCode: 400 });
      const result = await getUserPublicGroups(await getGateway(), alias, userIds);
      audit('scope.user_public_groups', envId, `${userIds.length} user(s), ${result.groups.length} group(s)`);
      return result;
    }),
  );

  app.get('/api/environments/:id/apps', async (req, reply) =>
    scopeLookup(req, reply, async (alias) => ({ apps: await listApps(await getGateway(), alias) })),
  );

  app.get('/api/environments/:id/apps/:definitionId/scope', async (req, reply) =>
    scopeLookup(req, reply, async (alias, envId) => {
      const { definitionId } = req.params as { definitionId: string };
      const preview = await getAppScope(await getGateway(), alias, definitionId);
      audit('scope.app_preview', envId, preview.app.developerName);
      return preview;
    }),
  );

  app.get('/api/dashboard', async (req) => {
    const db = getDb();
    const own = ownedSql(req);
    const envs = db.prepare(`SELECT * FROM environments WHERE 1=1${own.sql}`).all(...own.params);
    const last = db.prepare(`SELECT * FROM runs WHERE 1=1${own.sql} ORDER BY created_at DESC LIMIT 1`).get(...own.params) as Record<string, unknown> | undefined;
    const stats = last
      ? {
          permissionSets: (db.prepare('SELECT COUNT(*) AS c FROM sf_permission_sets WHERE run_id=?').get(last.id) as { c: number }).c,
          groups: (db.prepare('SELECT COUNT(*) AS c FROM sf_psg WHERE run_id=?').get(last.id) as { c: number }).c,
          users: (db.prepare('SELECT COUNT(*) AS c FROM sf_users WHERE run_id=?').get(last.id) as { c: number }).c,
          objects: (db.prepare('SELECT COUNT(DISTINCT sobject_type) AS c FROM perm_object WHERE run_id=?').get(last.id) as { c: number }).c,
          fields: (db.prepare('SELECT COUNT(*) AS c FROM perm_field WHERE run_id=?').get(last.id) as { c: number }).c,
          recordTypes: (db.prepare('SELECT COUNT(*) AS c FROM perm_record_type WHERE run_id=?').get(last.id) as { c: number }).c,
        }
      : null;
    const recent = db.prepare(`SELECT * FROM runs WHERE 1=1${own.sql} ORDER BY created_at DESC LIMIT 8`).all(...own.params);
    const warnings = last
      ? db.prepare('SELECT * FROM exceptions WHERE run_id=? ORDER BY id DESC LIMIT 8').all(last.id)
      : [];
    const personas = (db.prepare(`SELECT COUNT(*) AS c FROM personas WHERE 1=1${own.sql}`).get(...own.params) as { c: number }).c;
    return { environments: envs, lastRun: last ?? null, stats, recent, warnings, personas, fixture: config.isTest || config.gateway === 'fixture' };
  });

  app.get('/api/categories', async () => EXTRACTION_CATEGORIES);
  app.get('/api/stages', async () => STAGES);

  app.post('/api/runs', async (req, reply) => {
    const parsed = runConfigSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const ids: string[] = [];
    const batchId = parsed.data.compareEnvironments && parsed.data.environmentIds.length > 1 ? newBatchId() : null;
    try {
      for (const envId of parsed.data.environmentIds) {
        ids.push(createRun(envId, parsed.data, 'local-operator', batchId, requestUserId(req)));
      }
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
    return { runIds: ids };
  });

  app.get('/api/runs', async (req) => {
    const own = ownedSql(req, 'r.user_id');
    return getDb().prepare(`${RUN_SELECT} WHERE 1=1${own.sql} ORDER BY r.created_at DESC`).all(...own.params);
  });

  app.get('/api/runs/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const run = getDb().prepare(`${RUN_SELECT} WHERE r.id = ?`).get(id);
    if (!run) return reply.code(404).send({ error: 'Not found' });
    const stages = getDb().prepare('SELECT * FROM run_stages WHERE run_id = ?').all(id);
    const coverage = getDb().prepare('SELECT * FROM category_coverage WHERE run_id = ?').all(id);
    const files = getDb().prepare('SELECT * FROM generated_files WHERE run_id = ?').all(id);
    const exceptions = getDb().prepare('SELECT * FROM exceptions WHERE run_id = ? ORDER BY id DESC').all(id);
    return { run, stages, coverage, files, exceptions, scope: getRunScope(id) };
  });

  app.get('/api/runs/:id/events', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    let lastId = 0;
    const tick = () => {
      const rows = getDb()
        .prepare('SELECT * FROM run_events WHERE run_id = ? AND id > ? ORDER BY id')
        .all(id, lastId) as Array<Record<string, unknown>>;
      for (const row of rows) {
        lastId = Number(row.id);
        reply.raw.write(`data: ${JSON.stringify(row)}\n\n`);
      }
      const run = getDb().prepare('SELECT status, stage, retrieved_records, processed_records, exported_records, completeness_pct FROM runs WHERE id = ?').get(id);
      reply.raw.write(`event: snapshot\ndata: ${JSON.stringify(run)}\n\n`);
    };
    tick();
    const iv = setInterval(tick, 1000);
    req.raw.on('close', () => clearInterval(iv));
  });

  app.post('/api/runs/:id/cancel', async (req) => {
    requestCancel((req.params as { id: string }).id);
    return { ok: true };
  });

  app.patch('/api/runs/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const parsed = runNameSchema.min(1).safeParse((req.body as { name?: unknown })?.name);
    if (!parsed.success) return reply.code(400).send({ error: 'Enter a run name of 1 to 120 characters.' });
    const res = getDb().prepare('UPDATE runs SET name = ? WHERE id = ?').run(parsed.data, id);
    if (!res.changes) return reply.code(404).send({ error: 'Not found' });
    audit('run.rename', id, parsed.data);
    return { ok: true };
  });

  app.get('/api/runs/:id/export-sheets', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!getDb().prepare('SELECT 1 FROM runs WHERE id = ?').get(id)) return reply.code(404).send({ error: 'Not found' });
    return { sheets: exportableSheets(id) };
  });

  app.post('/api/runs/:id/exports', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const parsed = exportRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid export selection' });
    try {
      const result = await generateCustomExport(id, parsed.data);
      audit('file.custom_export', id, `${result.filename}: ${result.sheets} sheet(s), ${result.rows} row(s)`);
      return result;
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/runs/:id/security-matrix', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const requested = String((req.query as { tabs?: string }).tabs ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const unknown = requested.filter((t) => !(MATRIX_TABS as readonly string[]).includes(t));
    if (unknown.length) return reply.code(400).send({ error: `Unknown tab(s): ${unknown.join(', ')}` });
    try {
      const out = await buildSecurityMatrix(id, requested.length ? (requested as MatrixTab[]) : undefined);
      audit('file.security_matrix', id, `${out.filename}: ${out.tabs.join(', ')}`);
      return reply.headers(downloadHeaders('xlsx', out.filename, out.buffer.length)).send(out.buffer);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/runs/:id/data/:category', async (req) => {
    const { id, category } = req.params as { id: string; category: string };
    const q = req.query as { page?: string; pageSize?: string; q?: string };
    const page = Number(q.page ?? 1);
    const pageSize = Math.min(Number(q.pageSize ?? 50), 200);
    const table = categoryTable(category);
    if (!table) return { rows: [], total: 0 };
    const columns = tableColumns(table, HIDDEN_COLUMNS);
    const total = (getDb().prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE run_id = ?`).get(id) as { c: number }).c;
    const rows = getDb()
      .prepare(`SELECT ${columns.join(', ')} FROM ${table} WHERE run_id = ? LIMIT ? OFFSET ?`)
      .all(id, pageSize, (page - 1) * pageSize);
    return { rows, total, page, pageSize };
  });

  app.get('/api/runs/:id/data/:category/csv', async (req, reply) => {
    const { id, category } = req.params as { id: string; category: string };
    const table = categoryTable(category);
    if (!table) return reply.code(404).send({ error: 'Unknown category' });
    const run = getDb().prepare('SELECT id, name FROM runs WHERE id = ?').get(id) as { id: string; name: string | null } | undefined;
    if (!run) return reply.code(404).send({ error: 'Not found' });
    const all = tableColumns(table);
    const requested = String((req.query as { columns?: string }).columns ?? '')
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    const visible = all.filter((c) => !HIDDEN_COLUMNS.includes(c));
    const columns = requested.length ? visible.filter((c) => requested.includes(c)) : visible;
    if (!columns.length) return reply.code(400).send({ error: 'Select at least one known column' });
    const pages = pagedRows(table, columns, 'run_id = ?', [id], undefined, all.includes('row_key') ? 'row_key' : 'rowid');
    function* chunks() {
      yield '\uFEFF' + csvLine(columnLabels(columns));
      for (const page of pages) yield page.map(csvLine).join('');
    }
    audit('file.export', id, category);
    const stem = (run.name ?? 'run').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || 'run';
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
    reply.headers(downloadHeaders('csv', `${stem}_${category}_${stamp}.csv`));
    return reply.send(Readable.from(chunks()));
  });

  app.post('/api/run-configs', async (req) => {
    const id = newId('cfg_');
    const body = req.body as { name?: string; config: unknown };
    getDb()
      .prepare('INSERT INTO run_configs(id,name,config_json,created_at,updated_at) VALUES(?,?,?,?,?)')
      .run(id, body.name ?? 'Saved configuration', JSON.stringify(body.config), nowIso(), nowIso());
    return { id };
  });

  app.get('/api/personas', async (req) => {
    const own = ownedSql(req);
    const personas = getDb().prepare(`SELECT * FROM personas WHERE 1=1${own.sql} ORDER BY name`).all(...own.params);
    const mappings = getDb().prepare('SELECT * FROM persona_mappings').all();
    return { personas, mappings };
  });

  app.post('/api/personas', async (req, reply) => {
    const parsed = personaSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const id = newId('per_');
    getDb()
      .prepare(
        `INSERT INTO personas(id,name,description,business_role,mapping_criteria,mapping_status,mapping_source,created_at,updated_at,user_id)
         VALUES(?,?,?,?,?,'Proposed','manual',?,?,?)`,
      )
      .run(id, parsed.data.name, parsed.data.description, parsed.data.businessRole, parsed.data.mappingCriteria, nowIso(), nowIso(), requestUserId(req));
    getDb().prepare('INSERT INTO persona_history(persona_id,action,actor,detail,ts) VALUES(?,?,?,?,?)').run(id, 'created', 'local-operator', parsed.data.name, nowIso());
    audit('persona.create', id);
    return { id };
  });

  app.put('/api/personas/:id', async (req, reply) => {
    const parsed = personaSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const id = (req.params as { id: string }).id;
    getDb()
      .prepare('UPDATE personas SET name=?, description=?, business_role=?, mapping_criteria=?, updated_at=? WHERE id=?')
      .run(parsed.data.name, parsed.data.description, parsed.data.businessRole, parsed.data.mappingCriteria, nowIso(), id);
    getDb().prepare('INSERT INTO persona_history(persona_id,action,actor,detail,ts) VALUES(?,?,?,?,?)').run(id, 'updated', 'local-operator', parsed.data.name, nowIso());
    audit('persona.update', id);
    return { ok: true };
  });

  app.post('/api/persona-mappings/:id/:action', async (req, reply) => {
    const { id, action } = req.params as { id: string; action: string };
    if (!['approve', 'reject'].includes(action)) return reply.code(400).send({ error: 'Invalid action' });
    const status = action === 'approve' ? 'Approved' : 'Rejected';
    getDb().prepare('UPDATE persona_mappings SET status = ? WHERE id = ?').run(status, id);
    const mapping = getDb().prepare('SELECT persona_id FROM persona_mappings WHERE id = ?').get(id) as { persona_id: string };
    const pending = getDb()
      .prepare(`SELECT COUNT(*) AS c FROM persona_mappings WHERE persona_id = ? AND status = 'Proposed'`)
      .get(mapping.persona_id) as { c: number };
    if (pending.c === 0) {
      getDb().prepare('UPDATE personas SET mapping_status = ?, last_validated_at = ? WHERE id = ?').run(status, nowIso(), mapping.persona_id);
    }
    getDb().prepare('INSERT INTO persona_history(persona_id,action,actor,detail,ts) VALUES(?,?,?,?,?)').run(mapping.persona_id, action, 'local-operator', id, nowIso());
    audit(`persona.${action}`, id);
    return { ok: true };
  });

  app.get('/api/personas/:id/view', async (req) => {
    const id = (req.params as { id: string }).id;
    const persona = getDb().prepare('SELECT * FROM personas WHERE id = ?').get(id);
    const mappings = getDb().prepare('SELECT * FROM persona_mappings WHERE persona_id = ?').all(id);
    const lastRun = getDb().prepare('SELECT id FROM runs ORDER BY created_at DESC LIMIT 1').get() as { id: string } | undefined;
    const effective = lastRun
      ? getDb().prepare('SELECT * FROM effective_access WHERE run_id = ? AND persona_id = ? LIMIT 500').all(lastRun.id, id)
      : [];
    return { persona, mappings, effective, runId: lastRun?.id ?? null };
  });

  app.get('/api/personas/export', async (_req, reply) => {
    const data = {
      personas: getDb().prepare('SELECT * FROM personas').all(),
      mappings: getDb().prepare('SELECT * FROM persona_mappings').all(),
    };
    reply.header('content-type', 'application/json');
    return data;
  });

  app.post('/api/personas/import', async (req) => {
    const body = req.body as { personas?: Array<Record<string, unknown>>; mappings?: Array<Record<string, unknown>> };
    const db = getDb();
    for (const p of body.personas ?? []) {
      db.prepare(
        `INSERT OR REPLACE INTO personas(id,name,description,business_role,mapping_criteria,mapping_status,mapping_source,last_validated_at,created_at,updated_at)
         VALUES(@id,@name,@description,@business_role,@mapping_criteria,@mapping_status,@mapping_source,@last_validated_at,@created_at,@updated_at)`,
      ).run(p);
    }
    audit('persona.import', undefined, `${body.personas?.length ?? 0} personas`);
    return { ok: true };
  });

  app.post('/api/comparisons', async (req, reply) => {
    const parsed = comparisonCreateSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      const { productionRunId, sandboxRunId, leftLabel, rightLabel, name } = parsed.data;
      const id = compareRuns(productionRunId, sandboxRunId, { leftLabel, rightLabel, name });
      audit('comparison.create', id);
      return { id };
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/comparisons', async () =>
    getDb()
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM comparison_rows x WHERE x.comparison_id = c.id AND x.difference_status NOT IN ('Not compared')) AS difference_count,
                l.name AS left_run_name, r.name AS right_run_name
         FROM comparisons c LEFT JOIN runs l ON l.id = c.production_run_id LEFT JOIN runs r ON r.id = c.sandbox_run_id
         ORDER BY c.created_at DESC`,
      )
      .all(),
  );

  app.get('/api/comparisons/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const comparison = getDb().prepare('SELECT * FROM comparisons WHERE id = ?').get(id) as
      | { production_run_id: string; sandbox_run_id: string }
      | undefined;
    if (!comparison) return reply.code(404).send({ error: 'Not found' });
    const rows = getDb().prepare('SELECT * FROM comparison_rows WHERE comparison_id = ? ORDER BY category, difference_status, resource_api_name').all(id);
    const runs = {
      left: getDb().prepare(`${RUN_SELECT} WHERE r.id = ?`).get(comparison.production_run_id) ?? null,
      right: getDb().prepare(`${RUN_SELECT} WHERE r.id = ?`).get(comparison.sandbox_run_id) ?? null,
    };
    return { comparison, rows, summary: comparisonSummary(id), runs };
  });

  app.get('/api/comparisons/:id/export', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const format = (req.query as { format?: string }).format === 'csv' ? 'csv' : 'xlsx';
    try {
      const { file, filename } = await exportComparison(id, format);
      audit('comparison.export', id, filename);
      reply.headers(downloadHeaders(format, filename, fs.statSync(file).size));
      return reply.send(fs.createReadStream(file));
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/schedules', async (req) => {
    const own = ownedSql(req);
    return getDb().prepare(`SELECT * FROM schedules WHERE 1=1${own.sql} ORDER BY created_at DESC`).all(...own.params);
  });

  app.post('/api/schedules', async (req, reply) => {
    const parsed = scheduleSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const id = newId('sch_');
    getDb()
      .prepare(
        'INSERT INTO schedules(id,name,cron,timezone,enabled,config_json,created_at,user_id) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(id, parsed.data.name, parsed.data.cron, parsed.data.timezone, parsed.data.enabled ? 1 : 0, JSON.stringify(parsed.data.config), nowIso(), requestUserId(req));
    if (parsed.data.enabled) startSchedule(id, parsed.data.cron, parsed.data.timezone, parsed.data.config, requestUserId(req));
    audit('schedule.create', id);
    return { id };
  });

  app.put('/api/schedules/:id', async (req, reply) => {
    const parsed = scheduleSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const id = (req.params as { id: string }).id;
    getDb()
      .prepare('UPDATE schedules SET name=?, cron=?, timezone=?, enabled=?, config_json=? WHERE id=?')
      .run(parsed.data.name, parsed.data.cron, parsed.data.timezone, parsed.data.enabled ? 1 : 0, JSON.stringify(parsed.data.config), id);
    stopSchedule(id);
    if (parsed.data.enabled) startSchedule(id, parsed.data.cron, parsed.data.timezone, parsed.data.config, requestUserId(req));
    return { ok: true };
  });

  app.delete('/api/schedules/:id', async (req) => {
    const id = (req.params as { id: string }).id;
    stopSchedule(id);
    getDb().prepare('DELETE FROM schedules WHERE id = ?').run(id);
    return { ok: true };
  });

  app.get('/api/audit', async () => getDb().prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 500').all());

  app.get('/api/dictionary', async () => ({ columns: (await import('@spi/shared')).DATA_DICTIONARY }));

  app.get('/api/settings', async () => {
    const rows = getDb().prepare('SELECT key, value FROM settings WHERE key LIKE ?').all('ui_%') as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  });

  app.put('/api/settings', async (req) => {
    const body = req.body as Record<string, string>;
    const ins = getDb().prepare('INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)');
    for (const [k, v] of Object.entries(body)) ins.run(k, String(v));
    audit('settings.update');
    return { ok: true };
  });

  app.get('/api/files/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const file = getDb().prepare('SELECT * FROM generated_files WHERE id = ?').get(id) as
      | { run_id: string; kind: string; filename: string; rel_path: string; verified: number }
      | undefined;
    if (!file || !file.verified) return reply.code(404).send({ error: 'File not available' });
    const base = path.resolve(runDir(file.run_id));
    const abs = path.resolve(base, file.rel_path);
    if (!abs.startsWith(base + path.sep)) return reply.code(400).send({ error: 'Invalid file path' });
    if (!fs.existsSync(abs)) return reply.code(404).send({ error: 'File missing on disk' });
    const size = fs.statSync(abs).size;
    audit('file.download', id, file.filename);
    reply.headers(downloadHeaders(file.kind, file.filename, size));
    return reply.send(fs.createReadStream(abs));
  });
}

const RUN_SELECT = `SELECT r.*, e.alias AS environment_alias FROM runs r LEFT JOIN environments e ON e.id = r.environment_id`;

/** Internal columns never shown in result tables or ad-hoc CSV downloads. */
const HIDDEN_COLUMNS = ['run_id', 'row_key'];

function categoryTable(category: string) {
  const map: Record<string, string> = {
    object: 'perm_object',
    fls: 'perm_field',
    recordTypes: 'perm_record_type',
    profileObject: 'v_profile_object_permissions',
    profileFls: 'v_profile_field_permissions',
    profileSystem: 'v_profile_system_permissions',
    profileTabs: 'v_profile_tab_settings',
    profileSetup: 'v_profile_setup_access',
    inventory: 'sf_permission_sets',
    assignments: 'sf_ps_assignments',
    system: 'perm_system',
    sharing: 'sharing_owd',
    publicGroups: 'user_public_groups',
    effective: 'effective_access',
    quality: 'exceptions',
  };
  return map[category];
}
