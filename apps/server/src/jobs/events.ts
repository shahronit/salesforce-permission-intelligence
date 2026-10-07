import { getDb, nowIso } from '../db/client.js';

export function emit(runId: string, level: 'info' | 'warn' | 'error', message: string, stageId?: string, detail?: string) {
  getDb()
    .prepare('INSERT INTO run_events(run_id, ts, level, stage_id, message, detail) VALUES(?,?,?,?,?,?)')
    .run(runId, nowIso(), level, stageId ?? null, message, detail ?? null);
  if (level === 'warn') {
    getDb().prepare('UPDATE runs SET warning_count = warning_count + 1 WHERE id = ?').run(runId);
  }
  if (level === 'error') {
    getDb().prepare('UPDATE runs SET error_count = error_count + 1 WHERE id = ?').run(runId);
  }
}

export function addException(
  runId: string,
  category: string | null,
  severity: 'warning' | 'error',
  code: string,
  message: string,
  detail?: string,
) {
  getDb()
    .prepare('INSERT INTO exceptions(run_id, category, severity, code, message, detail, ts) VALUES(?,?,?,?,?,?,?)')
    .run(runId, category, severity, code, message, detail ?? null, nowIso());
  emit(runId, severity === 'error' ? 'error' : 'warn', message, undefined, detail);
}

export function setCoverage(
  runId: string,
  category: string,
  fields: {
    intendedScope?: string;
    retrievalSource?: string;
    retrievedCount?: number;
    exportedCount?: number;
    status?: string;
    completeness?: string;
    exceptionDetail?: string;
  },
) {
  getDb()
    .prepare(
      `INSERT INTO category_coverage(run_id, category, intended_scope, retrieval_source, retrieved_count, exported_count, status, completeness, exception_detail)
       VALUES(@runId,@category,@intendedScope,@retrievalSource,@retrievedCount,@exportedCount,@status,@completeness,@exceptionDetail)
       ON CONFLICT(run_id, category) DO UPDATE SET
         intended_scope=excluded.intended_scope,
         retrieval_source=excluded.retrieval_source,
         retrieved_count=excluded.retrieved_count,
         exported_count=excluded.exported_count,
         status=excluded.status,
         completeness=excluded.completeness,
         exception_detail=excluded.exception_detail`,
    )
    .run({
      runId,
      category,
      intendedScope: fields.intendedScope ?? null,
      retrievalSource: fields.retrievalSource ?? null,
      retrievedCount: fields.retrievedCount ?? null,
      exportedCount: fields.exportedCount ?? null,
      status: fields.status ?? null,
      completeness: fields.completeness ?? null,
      exceptionDetail: fields.exceptionDetail ?? null,
    });
}

export function bumpCounts(runId: string, retrieved = 0, processed = 0) {
  getDb()
    .prepare(
      'UPDATE runs SET retrieved_records = retrieved_records + ?, processed_records = processed_records + ? WHERE id = ?',
    )
    .run(retrieved, processed, runId);
}

export function isCancelled(runId: string) {
  const row = getDb().prepare('SELECT cancel_requested, status FROM runs WHERE id = ?').get(runId) as
    | { cancel_requested: number; status: string }
    | undefined;
  return Boolean(row?.cancel_requested) || row?.status === 'Cancelling';
}

export function assertNotCancelled(runId: string) {
  if (isCancelled(runId)) {
    const err = new Error('CANCELLED');
    err.name = 'CancelledError';
    throw err;
  }
}
