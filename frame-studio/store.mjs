import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const storage = resolve(process.env.DATA_DIR || 'runtime');
mkdirSync(join(storage, 'media'), { recursive: true });
const db = new DatabaseSync(join(storage, 'studio.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    password TEXT, credits INTEGER NOT NULL, plan TEXT DEFAULT '', expires TEXT, role TEXT DEFAULT 'member');
  CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), name TEXT NOT NULL,
    mime TEXT NOT NULL, size INTEGER NOT NULL, created TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), kind TEXT NOT NULL,
    title TEXT NOT NULL, input TEXT NOT NULL, status TEXT NOT NULL, cost INTEGER NOT NULL, created TEXT NOT NULL,
    result TEXT, remote_id TEXT, error TEXT, demo INTEGER NOT NULL DEFAULT 0, provider TEXT DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS jobs_owner ON jobs(user_id, created);
  CREATE TABLE IF NOT EXISTS ledger (id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), amount INTEGER NOT NULL,
    reason TEXT NOT NULL, created TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), plan TEXT NOT NULL,
    amount INTEGER NOT NULL, credits INTEGER NOT NULL, days INTEGER, status TEXT NOT NULL, created TEXT NOT NULL, paid TEXT);
`);
const jobColumns = new Set(db.prepare('PRAGMA table_info(jobs)').all().map(column => column.name));
if (!jobColumns.has('provider')) db.exec("ALTER TABLE jobs ADD COLUMN provider TEXT DEFAULT ''");
if (!jobColumns.has('attempts')) db.exec('ALTER TABLE jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');

export const now = () => new Date().toISOString();
export const all = (sql, ...params) => db.prepare(sql).all(...params);
export const get = (sql, ...params) => db.prepare(sql).get(...params);
export const run = (sql, ...params) => db.prepare(sql).run(...params);
export function transaction(action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const sessionHash = value => createHash('sha256').update(value).digest('hex');
export function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}
export function verifyPassword(password, hash) {
  const [salt, check] = String(hash || '').split(':');
  const actual = scryptSync(password, salt || 'missing-user', 64);
  return Boolean(check) && timingSafeEqual(actual, Buffer.from(check, 'hex'));
}
export function session(userId) {
  const token = randomBytes(32).toString('base64url');
  run('DELETE FROM sessions WHERE expires <= ?', Date.now());
  run('INSERT INTO sessions VALUES (?, ?, ?)', sessionHash(token), userId, Date.now() + 7 * 86400000);
  return token;
}
export function sessionUser(token) {
  if (!token) return null;
  return get('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.hash = ? AND s.expires > ?', sessionHash(token), Date.now());
}
export function removeSession(token) {
  if (token) run('DELETE FROM sessions WHERE hash = ?', sessionHash(token));
}
export function credits(user, amount, reason) {
  const result = run('UPDATE users SET credits = credits + ? WHERE id = ? AND credits + ? >= 0', amount, user, amount);
  if (!result.changes) throw Object.assign(new Error('算力余额不足，请先选择套餐'), { status: 402 });
  run('INSERT INTO ledger VALUES (?, ?, ?, ?, ?)', randomUUID(), user, amount, reason, now());
}
export function showJob(row) {
  if (!row) return null;
  const { user_id, remote_id, input, result, provider, attempts, ...publicFields } = row;
  return { ...publicFields, input: JSON.parse(input), result: result ? JSON.parse(result) : null };
}
export function showUser(user) {
  const { id, email, name, credits, plan, expires, role } = user;
  return { id, email, name, credits, plan, expires, role, demo: !user.password };
}
