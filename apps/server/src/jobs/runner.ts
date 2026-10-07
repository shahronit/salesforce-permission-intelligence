import { ACTIVE_RUN_STATUSES } from '@spi/shared';
import { getDb, nowIso, newId } from '../db/client.js';
import { audit } from '../auth.js';
import { runExtraction } from './extractionJob.js';

const inflight = new Set<string>();

export function createRun(environmentId: string, config: unknown, initiator = 'local-operator') {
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
    `INSERT INTO runs(id,environment_id,status,config_json,initiator,created_at) VALUES(?,?,?,?,?,?)`,
  ).run(id, environmentId, 'Queued', JSON.stringify(config), initiator, nowIso());
  audit('run.create', id, environmentId);
  queueMicrotask(() => {
    void start(id);
  });
  return id;
}

export async function start(runId: string) {
  if (inflight.has(runId)) return;
  inflight.add(runId);
  try {
    await runExtraction(runId);
  } finally {
    inflight.delete(runId);
  }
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
