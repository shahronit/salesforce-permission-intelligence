import { Cron } from 'croner';
import { getDb, nowIso } from '../db/client.js';
import { JiraClient, moverAllowed } from '../integrations/jira.js';
import { getIntegration } from '../integrations/store.js';
import { createSync, enqueueSync, type LinkRow } from './syncJob.js';

const OVERLAP_MS = 2 * 60_000;
let job: Cron | null = null;
let polling: Promise<PollResult> | null = null;

export type PollResult = { checkedLinks: number; found: number; queued: string[]; errors: string[] };

function setting(key: string) {
  return (getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
}

function putSetting(key: string, value: string) {
  getDb().prepare('INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)').run(key, value);
}

/**
 * Asks Jira which tickets moved into each link's trigger status since the last poll, and queues one sync per
 * move. The overlap re-reads the last two minutes; the unique (link, ticket, time) key drops repeats.
 */
export function pollJiraOnce(opts: { startSyncs?: boolean } = {}): Promise<PollResult> {
  polling ??= (async () => {
    const result: PollResult = { checkedLinks: 0, found: 0, queued: [], errors: [] };
    const cfg = getIntegration('jira');
    if (!cfg) {
      result.errors.push('Jira is not connected.');
      return result;
    }
    const started = new Date();
    const cursor = setting('jira_poll_cursor');
    const since = new Date((cursor ? new Date(cursor).getTime() : started.getTime() - cfg.pollMinutes * 60_000) - OVERLAP_MS);
    const client = new JiraClient(cfg);
    const links = getDb().prepare('SELECT * FROM matrix_links WHERE enabled = 1 ORDER BY created_at').all() as LinkRow[];
    for (const link of links) {
      result.checkedLinks++;
      try {
        const moves = await client.findTransitions(link.jira_jql ?? '', link.trigger_status, since);
        const allowed = JSON.parse(link.allowed_movers_json) as string[];
        for (const t of moves.filter((m) => moverAllowed(m, allowed))) {
          result.found++;
          const id = createSync(link, { key: t.key, summary: t.summary, movedBy: t.movedBy, transitionedAt: t.transitionedAt }, 'jira');
          if (id) result.queued.push(id);
        }
      } catch (err) {
        result.errors.push(`${link.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // A failed link keeps the cursor where it was, so its moves are found on the next poll.
    if (!result.errors.length) putSetting('jira_poll_cursor', started.toISOString());
    putSetting('jira_last_poll', JSON.stringify({ at: nowIso(), found: result.found, queued: result.queued.length, errors: result.errors }));
    if (opts.startSyncs !== false) result.queued.forEach((id) => void enqueueSync(id));
    return result;
  })().finally(() => {
    polling = null;
  });
  return polling;
}

export function stopJiraPoller() {
  job?.stop();
  job = null;
}

/** (Re)starts polling at the saved interval; stops it when Jira is not connected. */
export function restartJiraPoller() {
  stopJiraPoller();
  const cfg = getIntegration('jira');
  if (!cfg || process.env.NODE_ENV === 'test') return;
  const pattern = cfg.pollMinutes < 60 ? `*/${cfg.pollMinutes} * * * *` : `0 */${Math.max(1, Math.round(cfg.pollMinutes / 60))} * * *`;
  job = new Cron(pattern, { protect: true }, () => {
    void pollJiraOnce().catch(() => undefined);
  });
}
