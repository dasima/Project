import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { seedConversations } from './demo.mjs';

export function openStore(filename, demo) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);

  const find = db.prepare('SELECT data FROM conversations WHERE id = ?');
  const all = db.prepare('SELECT data FROM conversations ORDER BY updated_at DESC, id');
  const upsert = db.prepare(`
    INSERT INTO conversations VALUES (?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data
  `);
  const get = id => JSON.parse(find.get(id)?.data ?? 'null');
  const put = conversation => {
    upsert.run(conversation.id, new Date(conversation.updatedAt).toISOString(), JSON.stringify(conversation));
    return conversation;
  };

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const record = action();
      db.exec('COMMIT');
      return record;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  try {
    transaction(() => {
      const mode = demo ? 'demo' : 'live';
      const metadata = db.prepare("SELECT value FROM metadata WHERE key = 'mode'").get();
      if (metadata && metadata.value !== mode) {
        throw new Error('演示和正式环境必须使用各自的数据库。');
      }
      if (metadata) return;
      db.prepare("INSERT INTO metadata VALUES ('mode', ?)").run(mode);
      if (demo) seedConversations.forEach(put);
    });
  } catch (error) {
    db.close();
    throw error;
  }

  return {
    get,
    list: () => all.all().map(row => JSON.parse(row.data)),
    update: (id, update) => transaction(() => put(update(get(id)))),
    close: () => db.close(),
  };
}
