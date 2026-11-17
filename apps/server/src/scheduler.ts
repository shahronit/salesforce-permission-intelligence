import { Cron } from 'croner';
import type { RunConfig } from '@spi/shared';
import { getDb, nowIso } from './db/client.js';
import { createRun } from './jobs/runner.js';

const jobs = new Map<string, Cron>();

export function loadSchedules() {
  const rows = getDb().prepare('SELECT * FROM schedules').all() as Array<{
    id: string;
    cron: string;
    timezone: string;
    enabled: number;
    config_json: string;
    user_id: string | null;
  }>;
  for (const row of rows) {
    if (row.enabled) startSchedule(row.id, row.cron, row.timezone, JSON.parse(row.config_json) as RunConfig, row.user_id);
  }
}

export function startSchedule(id: string, cron: string, timezone: string, config: RunConfig, userId: string | null = null) {
  jobs.get(id)?.stop();
  const job = new Cron(cron, { timezone }, () => {
    getDb().prepare('UPDATE schedules SET last_run_at = ?, last_status = ? WHERE id = ?').run(nowIso(), 'started', id);
    for (const envId of config.environmentIds) {
      try {
        createRun(envId, config, 'scheduler', null, userId);
      } catch (err) {
        getDb()
          .prepare('UPDATE schedules SET last_status = ? WHERE id = ?')
          .run(err instanceof Error ? err.message : String(err), id);
      }
    }
  });
  jobs.set(id, job);
  const next = job.nextRun();
  getDb().prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(next?.toISOString() ?? null, id);
}

export function stopSchedule(id: string) {
  jobs.get(id)?.stop();
  jobs.delete(id);
}
