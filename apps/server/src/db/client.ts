import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { suggestRunName, type RunConfig } from '@spi/shared';
import { config } from '../config.js';

const schemaPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'schema.sql');

let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (db) return db;
  fs.mkdirSync(config.dataDir, { recursive: true });
  const file = path.join(config.dataDir, 'spi.sqlite');
  db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  db.exec(fs.readFileSync(schemaPath, 'utf8'));
  migrate(db);
  backfillRunNames(db);
  return db;
}

function backfillRunNames(conn: Database.Database) {
  const unnamed = conn.prepare('SELECT id, config_json FROM runs WHERE name IS NULL').all() as Array<{ id: string; config_json: string }>;
  if (!unnamed.length) return;
  const update = conn.prepare('UPDATE runs SET name = ? WHERE id = ?');
  conn.transaction(() => {
    for (const row of unnamed) {
      let scope: Partial<RunConfig>['scope'];
      try {
        scope = (JSON.parse(row.config_json) as Partial<RunConfig>).scope;
      } catch {
        scope = undefined;
      }
      update.run(suggestRunName(scope?.users ?? [], scope?.app?.label ?? null), row.id);
    }
  })();
}

/** Columns added after the first release. `CREATE TABLE IF NOT EXISTS` does not add them to existing databases. */
const ADDED_COLUMNS: Array<[table: string, column: string, type: string]> = [
  ['runs', 'name', 'TEXT'],
  ['runs', 'batch_id', 'TEXT'],
  ['runs', 'user_id', 'TEXT'],
  ['comparisons', 'name', 'TEXT'],
  ['comparisons', 'left_label', 'TEXT'],
  ['comparisons', 'right_label', 'TEXT'],
  ['comparisons', 'batch_id', 'TEXT'],
  ['comparisons', 'user_id', 'TEXT'],
  ['validation_rows', 'actual_json', 'TEXT'],
  ['sessions', 'user_id', 'TEXT'],
  ['environments', 'user_id', 'TEXT'],
  ['matrix_links', 'user_id', 'TEXT'],
  ['validations', 'user_id', 'TEXT'],
  ['personas', 'user_id', 'TEXT'],
  ['schedules', 'user_id', 'TEXT'],
];

function migrate(conn: Database.Database) {
  for (const [table, column, type] of ADDED_COLUMNS) {
    const cols = conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (cols.length && !cols.some((c) => c.name === column)) conn.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

export function closeDb() {
  db?.close();
  db = null;
}

export function nowIso() {
  return new Date().toISOString();
}

export function newId(prefix = '') {
  return `${prefix}${crypto.randomUUID()}`;
}
