import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { HttpError } from './http.mjs'
import { verifyMedia } from './media.mjs'

function ensure(condition, reason) {
  if (!condition) throw new HttpError(400, reason)
}

function text(input, max, label) {
  if (input == null) return ''
  ensure(typeof input === 'string' && !input.includes('\0'), label + '格式有误')
  const value = input.trim()
  ensure(value.length <= max, `${label}最多 ${max} 个字符`)
  return value
}

function validate(input, dirs) {
  ensure(input && typeof input === 'object' && !Array.isArray(input), '短剧信息格式有误')
  const title = text(input.title, 80, '剧名')
  const description = text(input.description, 1200, '简介')
  const category = text(input.category, 20, '分类') || '短剧'
  const cover = text(input.cover, 4096, '封面地址')
  const { published = false, sortOrder = 0, episodes = [] } = input
  ensure(title, '请填写剧名')
  ensure(typeof published === 'boolean', '上架状态有误')
  ensure(Number.isInteger(sortOrder) && Math.abs(sortOrder) <= 999999, '排序值须为 -999999 到 999999 之间的整数')
  ensure(Array.isArray(episodes) && episodes.length <= 500, '每部短剧最多 500 集')
  ensure(!published || cover, '请先添加封面再上架')
  ensure(!published || episodes.length, '请至少添加一集再上架')
  if (cover) verifyMedia(cover, 'cover', dirs)
  const entries = episodes.map((ep, i) => {
    const label = `第 ${i + 1} 集`
    ensure(ep && typeof ep === 'object' && !Array.isArray(ep), label + '信息有误')
    const url = text(ep.url, 4096, label + '视频地址')
    ensure(url, label + '缺少视频地址')
    verifyMedia(url, 'video', dirs)
    return { id: ep.id ?? null, title: text(ep.title, 80, label + '标题') || label, url }
  })
  return { title, description, category, cover, sortOrder, published, entries }
}

function summary(row) {
  return { ...row, published: Boolean(row.published) }
}

export function openCatalog(dirs, seed) {
  const db = new DatabaseSync(join(dirs.data, 'dramas.sqlite'))
  const missing = () => new HttpError(404, '短剧不存在或已下架')

  // 事务回调内只执行同步数据库操作，避免请求交错或仅保存部分剧集。
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const fields = `SELECT d.id, title, description, category, cover, sortOrder, published, updatedAt,
    (SELECT COUNT(*) FROM episodes WHERE dramaId = d.id) AS episodeCount FROM dramas d`

  function detail(id, admin) {
    const row = db.prepare(fields + ' WHERE d.id = ? AND (published = 1 OR ? = 1)').get(id, Number(admin))
    if (!row) throw missing()
    const episodes = db.prepare('SELECT id, title, url FROM episodes WHERE dramaId = ? ORDER BY position').all(id)
    return { ...summary(row), episodes }
  }

  function write(id, drama) {
    const { title, description, category, cover, sortOrder, published, entries } = drama
    const values = [title, description, category, cover, sortOrder, Number(published), new Date().toISOString()]
    if (id === null) {
      const result = db.prepare(`INSERT INTO dramas (title, description, category, cover, sortOrder, published, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(...values)
      id = result.lastInsertRowid
    } else {
      const result = db.prepare(`UPDATE dramas SET title=?, description=?, category=?, cover=?, sortOrder=?,
        published=?, updatedAt=? WHERE id=?`).run(...values, id)
      if (!result.changes) throw missing()
    }
    // 排序与主键分开保存。已有剧集移动后仍能与客户端的续播记录对应。
    const available = new Set(db.prepare('SELECT id FROM episodes WHERE dramaId = ?').all(id).map(ep => ep.id))
    db.prepare('DELETE FROM episodes WHERE dramaId = ?').run(id)
    const insert = db.prepare('INSERT INTO episodes (id, dramaId, position, title, url) VALUES (?, ?, ?, ?, ?)')
    entries.forEach((ep, index) => {
      ensure(ep.id === null || available.delete(ep.id), '剧集编号重复或已失效，请刷新后重试')
      insert.run(ep.id, id, index, ep.title, ep.url)
    })
    return id
  }

  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS dramas (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, description TEXT NOT NULL, category TEXT NOT NULL,
        cover TEXT NOT NULL, sortOrder INTEGER NOT NULL, published INTEGER NOT NULL,
        updatedAt TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS episodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dramaId INTEGER NOT NULL REFERENCES dramas(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
        UNIQUE(dramaId, position)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_episode_url ON episodes(url);
      CREATE INDEX IF NOT EXISTS idx_drama_cover ON dramas(cover);
    `)
    transaction(() => {
      if (db.prepare('PRAGMA user_version').get().user_version !== 0) return
      if (seed) {
        const source = JSON.parse(readFileSync(join(dirs.demo, 'catalog.json'), 'utf8').replace(/^\uFEFF/, ''))
        for (const item of source) write(null, validate(item, dirs))
      }
      // 即使管理员把片库清空，重启时也不会再次导入样片。
      db.exec('PRAGMA user_version = 1')
    })
  } catch (error) {
    db.close()
    throw error
  }

  return {
    list(admin) {
      return db.prepare(fields + ' WHERE published = 1 OR ? = 1 ORDER BY sortOrder DESC, updatedAt DESC, d.id DESC')
        .all(Number(admin)).map(summary)
    },
    detail,
    save(id, input) {
      const drama = validate(input, dirs)
      return transaction(() => detail(write(id, drama), true))
    },
    remove(id) {
      if (!db.prepare('DELETE FROM dramas WHERE id = ?').run(id).changes) throw missing()
    },
    isPublished(path) {
      return !!db.prepare(`SELECT 1 FROM dramas WHERE cover = ? AND published = 1
        UNION ALL SELECT 1 FROM episodes e JOIN dramas d ON d.id = e.dramaId
        WHERE e.url = ? AND d.published = 1 LIMIT 1`).get(path, path)
    },
    close() { db.close() }
  }
}
