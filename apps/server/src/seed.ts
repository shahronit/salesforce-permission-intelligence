import { config } from './config.js';
import { getDb, nowIso, newId } from './db/client.js';

export function seedFixtureEnvironment() {
  if (!(config.isTest || config.gateway === 'fixture')) return;
  const existing = getDb().prepare('SELECT id FROM environments WHERE alias = ?').get('fixtureSandbox');
  if (existing) return;
  getDb()
    .prepare('INSERT INTO environments(id,alias,label,status,created_at) VALUES(?,?,?,?,?)')
    .run(newId('env_'), 'fixtureSandbox', 'Sandbox', 'Unknown', nowIso());
}
