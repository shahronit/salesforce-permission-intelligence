import fs from 'node:fs';
import path from 'node:path';
import {
  ACTIVE_RUN_STATUSES,
  accessTypeDef,
  mappingProblems,
  runConfigSchema,
  sheetOrgMismatch,
  type BlockSheetConfig,
  type MatrixSheetConfig,
  type MatrixSourceKind,
  type OrgMatrixTabId,
  type ValidationSheetConfig,
} from '@spi/shared';
import { audit } from '../auth.js';
import { getDb, newId, nowIso } from '../db/client.js';
import { jiraClient } from '../integrations/jira.js';
import { getIntegration } from '../integrations/store.js';
import { createRun } from '../jobs/runner.js';
import { personaFromRunId } from '../jobs/scope.js';
import { runValidationCheck, summarize, validationDir } from '../validation/check.js';
import { headerRowCandidates, sheetFromGrid, type ParsedSheet } from '../validation/parseUpload.js';
import { AccessModel } from './accessModel.js';
import { blockProblems, compareBlocks, type BlockOutcome, type BlockResultRow } from './blockLayout.js';
import { sourceFor, updateStem } from './sources.js';
import { readSheetOrg } from './sheetOrg.js';
import type { RawTab } from './types.js';
import { buildUpdate, type ResultRow } from './writeback.js';
import { pivotWide, wideProblems } from './wideLayout.js';

export type LinkRow = {
  id: string;
  name: string;
  source_kind: MatrixSourceKind;
  source_ref: string;
  source_title: string | null;
  environment_id: string;
  run_config_json: string;
  sheets_json: string;
  jira_jql: string | null;
  trigger_status: string;
  allowed_movers_json: string;
  comment_on_ticket: number;
  enabled: number;
  user_id?: string | null;
};

type SyncRow = {
  id: string;
  link_id: string;
  trigger: 'jira' | 'manual';
  ticket_key: string;
  ticket_summary: string | null;
  moved_by: string | null;
  transitioned_at: string;
  reuse_run_id: string | null;
  status: string;
};

const ACTIVE = ACTIVE_RUN_STATUSES as readonly string[];
export const RUN_POLL_MS = { value: 2000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const queue: string[] = [];
let draining: Promise<void> | null = null;

function setStatus(id: string, status: string, stage: string | null, extra: Record<string, unknown> = {}) {
  const cols = Object.keys(extra);
  getDb()
    .prepare(`UPDATE matrix_syncs SET status = ?, stage = ?${cols.map((c) => `, ${c} = ?`).join('')} WHERE id = ?`)
    .run(status, stage, ...cols.map((c) => extra[c]), id);
}

/** Records a sync for a ticket move. Returns null when this move was already recorded. */
export function createSync(
  link: Pick<LinkRow, 'id'>,
  t: { key: string; summary: string | null; movedBy: string | null; transitionedAt: string },
  trigger: 'jira' | 'manual',
  reuseRunId: string | null = null,
) {
  const id = newId('mxs_');
  const res = getDb()
    .prepare(
      `INSERT OR IGNORE INTO matrix_syncs(id, link_id, trigger, ticket_key, ticket_summary, moved_by, transitioned_at, reuse_run_id, status, stage, created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(id, link.id, trigger, t.key, t.summary, t.movedBy, t.transitionedAt, reuseRunId, 'Queued', 'Waiting to start', nowIso());
  return res.changes ? id : null;
}

/** Runs queued syncs one at a time, so two tickets never extract from the same org at once. */
export function enqueueSync(id: string) {
  if (!queue.includes(id)) queue.push(id);
  draining ??= (async () => {
    try {
      while (queue.length) await runSync(queue.shift()!);
    } finally {
      draining = null;
    }
  })();
  return draining;
}

export function idleSyncs() {
  return draining ?? Promise.resolve();
}

/** On start-up: fail syncs a restart interrupted, and queue the ones that had not started. */
export function resumeSyncs() {
  const db = getDb();
  db.prepare(`UPDATE matrix_syncs SET status = 'Failed', error = ?, finished_at = ? WHERE status IN ('Extracting','Comparing','Writing')`).run(
    'Interrupted by a server restart. Retry the sync.',
    nowIso(),
  );
  const queued = db.prepare(`SELECT id FROM matrix_syncs WHERE status = 'Queued' ORDER BY created_at`).all() as Array<{ id: string }>;
  queued.forEach((q) => void enqueueSync(q.id));
}

async function startRun(link: LinkRow, sync: SyncRow) {
  const stored = JSON.parse(link.run_config_json) as { config: Record<string, unknown>; scopeFromRunId?: string | null };
  const persona = stored.scopeFromRunId ? personaFromRunId(stored.scopeFromRunId) : null;
  const cfg = runConfigSchema.parse({
    ...stored.config,
    environmentIds: [link.environment_id],
    compareEnvironments: false,
    name: (persona
      ? `User persona - ${persona}`
      : sync.ticket_key.trim()
        ? `${sync.ticket_key} security matrix`
        : 'security matrix'
    ).slice(0, 120),
  });
  const deadline = Date.now() + 3 * 3600_000;
  for (;;) {
    try {
      return createRun(link.environment_id, cfg, sync.ticket_key.trim() ? `jira:${sync.ticket_key}` : 'manual', null, link.user_id ?? null);
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode !== 409 || Date.now() > deadline) throw err;
      setStatus(sync.id, 'Extracting', 'Waiting for another extraction of this org to finish');
      await sleep(RUN_POLL_MS.value * 5);
    }
  }
}

async function waitForRun(runId: string) {
  for (;;) {
    const run = getDb().prepare('SELECT status FROM runs WHERE id = ?').get(runId) as { status: string } | undefined;
    if (!run) throw new Error(`Run ${runId} no longer exists.`);
    if (!ACTIVE.includes(run.status)) return run.status;
    await sleep(RUN_POLL_MS.value);
  }
}

function neededHeaders(cfg: MatrixSheetConfig) {
  if (cfg.layout === 'wide') return [cfg.itemColumn, cfg.objectColumn, ...cfg.subjectColumns].filter(Boolean) as string[];
  if (cfg.layout === 'long') return Object.values(cfg.mapping);
  return [];
}

function sheetForConfig(tab: RawTab | undefined, cfg: MatrixSheetConfig, fallback?: ParsedSheet) {
  if (!tab) return fallback;
  const need = neededHeaders(cfg);
  const starts: Array<number | undefined> = [undefined, ...headerRowCandidates(tab.grid)];
  for (const start of starts) {
    const s = sheetFromGrid(tab.name, tab.grid, start);
    if (s && need.every((h) => s.headers.includes(h))) return s;
  }
  return fallback ?? sheetFromGrid(tab.name, tab.grid) ?? undefined;
}

/** Long-layout sheets for the check, with matrix tabs pivoted, plus the problems that stop the check. */
export function prepareSheets(parsed: ParsedSheet[], sheets: MatrixSheetConfig[], raw: RawTab[], persona?: string | null) {
  const byName = new Map(parsed.map((s) => [s.name, s]));
  const rawByName = new Map(raw.map((t) => [t.name, t]));
  const longSheets: ParsedSheet[] = [];
  const longCfgs: ValidationSheetConfig[] = [];
  const blockCfgs: BlockSheetConfig[] = [];
  const problems: string[] = [];
  for (const cfg of sheets.filter((s) => s.include)) {
    const sheet = sheetForConfig(rawByName.get(cfg.sheetName), cfg, byName.get(cfg.sheetName));
    if (!sheet) {
      problems.push(`Tab "${cfg.sheetName}" is no longer in the sheet`);
      continue;
    }
    if (cfg.layout === 'blocks') {
      const p = blockProblems(cfg, rawByName.get(cfg.sheetName)?.grid ?? []);
      if (p.length) problems.push(...p.map((x) => `${cfg.sheetName}: ${x}`));
      else blockCfgs.push(cfg);
    } else if (cfg.layout === 'wide') {
      const p = wideProblems(cfg, sheet.headers);
      if (p.length) {
        problems.push(...p.map((x) => `${cfg.sheetName}: ${x}`));
        continue;
      }
      const pivot = pivotWide(sheet, cfg, persona);
      longSheets.push(pivot.sheet);
      longCfgs.push(pivot.cfg);
    } else {
      const def = accessTypeDef(cfg.accessType);
      const p = def ? mappingProblems(def, cfg, sheet.headers) : [`unknown access type ${cfg.accessType}`];
      if (p.length) {
        problems.push(...p.map((x) => `${cfg.sheetName}: ${x}`));
        continue;
      }
      const { layout: _layout, addMissingRows: _missing, ...rest } = cfg;
      longSheets.push(sheet);
      longCfgs.push(rest);
    }
  }
  return { longSheets, longCfgs, blockCfgs, problems };
}

/** Stores the object level access matrix results with the validation, after the other tabs' rows. */
function storeBlockResults(validationId: string, name: string, results: BlockResultRow[], checkedLong: boolean, sheets: MatrixSheetConfig[]) {
  const db = getDb();
  const start = (db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM validation_rows WHERE validation_id = ?').get(validationId) as { n: number }).n;
  const ins = db.prepare(
    `INSERT INTO validation_rows(validation_id, seq, source_sheet, source_row, subject_type, subject, access_type, item, expected, actual, result, explanation, actual_json)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
  );
  db.transaction(() => {
    results.forEach((r, i) =>
      ins.run(validationId, start + i + 1, r.sheet, r.row, r.subjectType, r.subject, 'object_permissions', r.item, r.expected, r.actual, r.result, r.explanation),
    );
    const update = checkedLong
      ? db.prepare('UPDATE validations SET summary_json = ? WHERE id = ?').bind(JSON.stringify(summarize(validationId)), validationId)
      : db
          .prepare('UPDATE validations SET status = ?, name = ?, mapping_json = ?, summary_json = ?, checked_at = ? WHERE id = ?')
          .bind('Completed', name, JSON.stringify(sheets), JSON.stringify(summarize(validationId)), nowIso(), validationId);
    update.run();
  })();
}

export async function runSync(syncId: string) {
  const db = getDb();
  const sync = db.prepare('SELECT * FROM matrix_syncs WHERE id = ?').get(syncId) as SyncRow | undefined;
  if (!sync || sync.status !== 'Queued') return;
  const link = db.prepare('SELECT * FROM matrix_links WHERE id = ?').get(sync.link_id) as LinkRow | undefined;
  try {
    if (!link) throw new Error('The matrix link was deleted.');

    // 1. Fresh read-only extraction (or an existing completed run, when one was chosen).
    let runId = sync.reuse_run_id;
    if (runId) {
      const run = db.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as { status: string } | undefined;
      if (!run?.status.startsWith('Completed')) throw new Error('The chosen run is not a completed run.');
      setStatus(syncId, 'Extracting', 'Using an existing run', { run_id: runId });
    } else {
      setStatus(syncId, 'Extracting', 'Starting a read-only extraction');
      runId = await startRun(link, sync);
      setStatus(syncId, 'Extracting', 'Extracting from the org (read-only)', { run_id: runId });
      const status = await waitForRun(runId);
      if (!status.startsWith('Completed')) throw new Error(`The extraction ended with status ${status}. Open the run for details.`);
    }

    // 2. Read the current sheet and check it against the run.
    setStatus(syncId, 'Comparing', 'Reading the sheet');
    const source = sourceFor(link.source_kind, link.source_ref);
    const read = await source.read();
    const parsed = read.tabs.map((t) => sheetFromGrid(t.name, t.grid)).filter((s): s is ParsedSheet => Boolean(s));
    const stored = JSON.parse(link.run_config_json) as { addMissingRows?: boolean; addMissingTabs?: OrgMatrixTabId[] };
    const addMissingRows = stored.addMissingRows ?? true;
    const addMissingTabs = stored.addMissingTabs ?? [];
    const sheets = (JSON.parse(link.sheets_json) as MatrixSheetConfig[]).map((s) => ({ ...s, addMissingRows }));
    const prepared = prepareSheets(parsed, sheets, read.tabs, personaFromRunId(runId));
    if (prepared.problems.length) throw new Error(`The sheet no longer matches the saved mapping: ${prepared.problems.join('. ')}`);
    if (!prepared.longCfgs.length && !prepared.blockCfgs.length) throw new Error('No tabs are included in this link.');

    setStatus(syncId, 'Comparing', 'Comparing with the org');
    const validationId = newId('val_');
    fs.mkdirSync(validationDir(validationId), { recursive: true });
    fs.writeFileSync(path.join(validationDir(validationId), 'parsed.json'), JSON.stringify(prepared.longSheets));
    const meta = prepared.longSheets.map((s) => ({ name: s.name, headers: s.headers, rowCount: s.rows.length, sample: s.rows.slice(0, 5).map((r) => r.cells), detected: null }));
    db.prepare('INSERT INTO validations(id, run_id, name, source_filename, status, sheets_json, created_at) VALUES(?,?,?,?,?,?,?)').run(
      validationId,
      runId,
      `${sync.ticket_key} ${link.name}`.slice(0, 120),
      read.title || link.source_title || link.name,
      'Draft',
      JSON.stringify(meta),
      nowIso(),
    );
    setStatus(syncId, 'Comparing', 'Comparing with the org', { validation_id: validationId });
    const checkName = `${sync.ticket_key} ${link.name}`.slice(0, 120);
    if (prepared.longCfgs.length) runValidationCheck(validationId, { name: checkName, sheets: prepared.longCfgs });
    const blocks = new Map<string, BlockOutcome>();
    if (prepared.blockCfgs.length) {
      const model = new AccessModel(runId);
      for (const cfg of prepared.blockCfgs) blocks.set(cfg.sheetName, compareBlocks(model, read.tabs.find((t) => t.name === cfg.sheetName)!, cfg));
      storeBlockResults(validationId, checkName, [...blocks.values()].flatMap((o) => o.results), prepared.longCfgs.length > 0, sheets);
    }

    // 3. Uploads: edit the original file in place (same format). Live Google/SharePoint files get new tabs instead.
    setStatus(syncId, 'Writing', 'Updating the matrix');
    const run = db
      .prepare(`SELECT r.name, r.org_id, r.org_name, r.environment_label FROM runs r WHERE r.id = ?`)
      .get(runId) as { name: string | null; org_id: string | null; org_name: string | null; environment_label: string | null };
    const rows = db
      .prepare('SELECT source_sheet, source_row, subject_type, subject, access_type, item, result, explanation, actual_json FROM validation_rows WHERE validation_id = ? ORDER BY seq')
      .all(validationId) as ResultRow[];
    const rawByName = new Map(read.tabs.map((t) => [t.name, t]));
    const included = sheets.filter((s) => s.include);
    const plan = buildUpdate({
      tabs: included.map((cfg) => ({ raw: rawByName.get(cfg.sheetName)!, parsed: parsed.find((p) => p.name === cfg.sheetName)!, cfg })),
      rows,
      inPlace: link.source_kind.startsWith('upload'),
      meta: {
        ticketKey: sync.ticket_key,
        ticketSummary: sync.ticket_summary,
        movedBy: sync.moved_by,
        triggerStatus: link.trigger_status,
        trigger: sync.trigger,
        transitionedAt: sync.transitioned_at,
        orgName: run.org_name,
        environmentLabel: run.environment_label,
        orgId: run.org_id,
        runName: run.name,
        runId,
      },
      existingTitles: read.tabs.map((t) => t.name),
      blocks,
    });
    const stem = updateStem(sync.ticket_key, sync.transitioned_at.slice(0, 10));
    const written = await source.write(plan.writes, { syncId, stem, runId, addMissingTabs });
    const orgWarning = sheetOrgMismatch(readSheetOrg(read.tabs), {
      verified_org_id: run.org_id,
      org_name: run.org_name,
      label: run.environment_label,
    });
    const output = { ...written, changed: plan.changed, added: plan.added, unchecked: plan.unchecked, comment: null as string | null, orgWarning };

    if (link.comment_on_ticket && sync.ticket_key.trim()) {
      try {
        const where = written.url ? written.url : 'a copy you can download from the Permission Intelligence app';
        await jiraClient(getIntegration('jira')).addComment(
          sync.ticket_key,
          `Security matrix "${link.name}" was checked against the org: ${plan.changed} cell(s) changed, ${plan.added} added, ${plan.unchecked} not checked. Updated: ${written.tabs.join(', ')} in ${where}.`,
        );
        output.comment = 'Posted';
      } catch (err) {
        output.comment = `Not posted: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    setStatus(syncId, 'Completed', null, { output_json: JSON.stringify(output), finished_at: nowIso(), error: null });
    db.prepare('UPDATE matrix_links SET last_synced_at = ? WHERE id = ?').run(nowIso(), link.id);
    audit('matrix.sync', syncId, `${sync.ticket_key}: ${plan.changed} changed, ${plan.added} added, ${plan.unchecked} not checked`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setStatus(syncId, 'Failed', null, { error: message, finished_at: nowIso() });
    audit('matrix.sync_failed', syncId, message.slice(0, 500));
  }
}
