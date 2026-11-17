import { ACTIVE_RUN_STATUSES, suggestRunName, type RunConfig } from '@spi/shared';
import { getDb, nowIso, newId } from '../db/client.js';
import { audit } from '../auth.js';
import { compareRuns } from '../analysis/comparison.js';
import { emit } from './events.js';
import { runExtraction } from './extractionJob.js';

const inflight = new Set<string>();

/** Name stored on the run: the requested name, else one suggested from the scope. */
export function runName(config: Partial<RunConfig>) {
  const requested = config.name?.trim();
  if (requested) return requested.slice(0, 120);
  return suggestRunName(config.scope?.users ?? [], config.scope?.app?.label ?? null);
}

export function createRun(environmentId: string, config: unknown, initiator = 'local-operator', batchId: string | null = null, userId: string | null = null) {
  const db = getDb();
  const active = db
    .prepare(`SELECT id FROM runs WHERE environment_id = ? AND status IN (${ACTIVE_RUN_STATUSES.map(() => '?').join(',')})`)
    .get(environmentId, ...ACTIVE_RUN_STATUSES) as { id: string } | undefined;
  if (active) {
    const err = new Error(`An extraction is already running for this environment (${active.id})`);
    (err as Error & { statusCode?: number }).statusCode = 409;
    throw err;
  }
  const id = newId('run_');
  db.prepare(
    `INSERT INTO runs(id,environment_id,status,config_json,initiator,created_at,name,batch_id,user_id) VALUES(?,?,?,?,?,?,?,?,?)`,
  ).run(id, environmentId, 'Queued', JSON.stringify(config), initiator, nowIso(), runName(config as Partial<RunConfig>), batchId, userId);
  audit('run.create', id, environmentId);
  queueMicrotask(() => {
    void start(id);
  });
  return id;
}

export function newBatchId() {
  return newId('bat_');
}

export async function start(runId: string) {
  if (inflight.has(runId)) return;
  inflight.add(runId);
  try {
    await runExtraction(runId);
  } finally {
    inflight.delete(runId);
  }
  try {
    maybeAutoCompare(runId);
  } catch (err) {
    emit(runId, 'warn', `Automatic org comparison failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * When every run started together for several orgs has finished, compares each completed run against the
 * baseline (the first Production run, else the first selected org). Read-only; never synchronizes anything.
 */
export function maybeAutoCompare(runId: string) {
  const db = getDb();
  const run = db.prepare('SELECT batch_id, name FROM runs WHERE id = ?').get(runId) as { batch_id: string | null; name: string | null } | undefined;
  if (!run?.batch_id) return [];
  const siblings = db
    .prepare('SELECT id, status, environment_label FROM runs WHERE batch_id = ? ORDER BY rowid')
    .all(run.batch_id) as Array<{ id: string; status: string; environment_label: string | null }>;
  if (siblings.some((s) => (ACTIVE_RUN_STATUSES as readonly string[]).includes(s.status))) return [];
  if (db.prepare('SELECT 1 FROM comparisons WHERE batch_id = ?').get(run.batch_id)) return [];
  const done = siblings.filter((s) => s.status.startsWith('Completed'));
  if (done.length < 2) {
    emit(runId, 'warn', 'Automatic org comparison skipped: fewer than two runs in this batch completed.');
    return [];
  }
  const base = done.find((s) => s.environment_label === 'Production') ?? done[0];
  const ids: string[] = [];
  for (const other of done) {
    if (other.id === base.id) continue;
    const id = compareRuns(base.id, other.id, { batchId: run.batch_id });
    db.prepare('UPDATE comparisons SET name = ? || \': \' || name WHERE id = ?').run(run.name ?? 'Org audit', id);
    audit('comparison.auto', id, run.batch_id);
    for (const s of [base.id, other.id]) emit(s, 'info', `Org comparison ${id} created. Open Environment Comparisons to review it.`);
    ids.push(id);
  }
  return ids;
}

export function requestCancel(runId: string) {
  getDb().prepare('UPDATE runs SET cancel_requested = 1, status = ? WHERE id = ?').run('Cancelling', runId);
  audit('run.cancel', runId);
}

export function markInterrupted() {
  getDb()
    .prepare(`UPDATE runs SET status = 'Interrupted', finished_at = ? WHERE status IN ('Queued','Running','Cancelling')`)
    .run(nowIso());
}
