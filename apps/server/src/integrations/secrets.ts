import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { getDb } from '../db/client.js';

const PREFIX = 'secret:';
let cachedKey: Buffer | null = null;

/** AES-256 key from SPI_SECRET_KEY, else a random key kept in the data directory (owner-only permissions). */
function key(): Buffer {
  if (cachedKey) return cachedKey;
  const fromEnv = process.env.SPI_SECRET_KEY?.trim();
  if (fromEnv) {
    cachedKey = crypto.createHash('sha256').update(fromEnv).digest();
    return cachedKey;
  }
  const file = path.join(config.dataDir, 'secret.key');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(file, crypto.randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' });
  }
  cachedKey = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
  if (cachedKey.length !== 32) throw new Error('secret.key is not a valid 32-byte key');
  return cachedKey;
}

export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}

export function decrypt(stored: string): string {
  const [v, iv, tag, ct] = stored.split(':');
  if (v !== 'v1' || !iv || !tag || ct === undefined) throw new Error('Unsupported secret format');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64')), decipher.final()]).toString('utf8');
}

export function setSecret(name: string, value: string | null) {
  const db = getDb();
  if (value === null) db.prepare('DELETE FROM settings WHERE key = ?').run(PREFIX + name);
  else db.prepare('INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)').run(PREFIX + name, encrypt(value));
}

export function getSecret(name: string): string | null {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(PREFIX + name) as { value: string } | undefined;
  if (!row) return null;
  try {
    return decrypt(row.value);
  } catch {
    // A changed SPI_SECRET_KEY makes old values unreadable; they must be entered again.
    return null;
  }
}

export function setSecretJson(name: string, value: unknown) {
  setSecret(name, value === null ? null : JSON.stringify(value));
}

export function getSecretJson<T>(name: string): T | null {
  const raw = getSecret(name);
  return raw ? (JSON.parse(raw) as T) : null;
}

/** Shows only that a secret exists and its last characters. */
export function maskSecret(value: string | null | undefined) {
  if (!value) return null;
  return value.length <= 8 ? '••••' : `••••${value.slice(-4)}`;
}
