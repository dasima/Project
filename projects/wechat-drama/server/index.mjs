import { existsSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAuth } from './auth.mjs'
import { openCatalog } from './catalog.mjs'
import { HttpError, readJSON, sendJSON } from './http.mjs'
import { serveStatic, upload } from './media.mjs'

const project = fileURLToPath(new URL('../', import.meta.url))
const csp = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data: blob:", "media-src 'self' https: blob:",
  "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'"
].join('; ')

export function createApp(options = {}) {
  const {
    root = project, dataDir = join(root, 'data'), production = false,
    password, publicOrigin, seed = !production
  } = options
  const dirs = {
    data: dataDir, uploads: join(dataDir, 'uploads'), demo: join(root, 'demo'), web: join(root, 'web')
  }
  mkdirSync(dirs.uploads, { recursive: true, mode: 0o700 })
  const auth = createAuth({ data: dirs.data, password, production, publicOrigin })
  const catalog = openCatalog(dirs, seed)

  async function route(req, res) {
    const method = req.method
    if (!req.url.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) {
      throw new HttpError(400, '请求路径有误')
    }
    const { pathname: path, searchParams } = new URL(req.url, 'http://localhost')
    if (!path.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, '请求方法不支持')
      return serveStatic(req, res, path, dirs, url => auth.authenticated(req) || catalog.isPublished(url))
    }

    const admin = path.startsWith('/api/admin/')
    if (admin) {
      if (method !== 'GET' && method !== 'HEAD') auth.verifyOrigin(req)
      if (method === 'GET' && path === '/api/admin/session') {
        return sendJSON(res, { authenticated: auth.authenticated(req) })
      }
      if (method === 'POST' && path === '/api/admin/login') {
        auth.login(req, res, (await readJSON(req, 4096))?.password)
        return sendJSON(res, { authenticated: true })
      }
      if (method === 'POST' && path === '/api/admin/logout') {
        auth.logout(req, res)
        return sendJSON(res, { authenticated: false })
      }
      if (!auth.authenticated(req)) throw new HttpError(401, '请先登录管理后台')
      if (method === 'POST' && path === '/api/admin/upload') {
        return sendJSON(res, await upload(req, searchParams.get('kind'), dirs), 201)
      }
    }

    const match = /^\/api\/(?:admin\/)?dramas(?:\/([1-9]\d*))?$/.exec(path)
    if (!match) throw new HttpError(404, '接口不存在')
    const id = match[1] ? Number(match[1]) : null
    if (id !== null && !Number.isSafeInteger(id)) throw new HttpError(400, '短剧编号有误')
    if (method === 'GET') {
      return sendJSON(res, id === null ? { items: catalog.list(admin) } : { item: catalog.detail(id, admin) })
    }
    if (admin && ((method === 'POST' && id === null) || (method === 'PUT' && id !== null))) {
      const item = catalog.save(id, await readJSON(req))
      return sendJSON(res, { item }, id === null ? 201 : 200)
    }
    if (admin && method === 'DELETE' && id !== null) {
      catalog.remove(id)
      return sendJSON(res, { ok: true })
    }
    throw new HttpError(405, '请求方法不支持')
  }

  const server = createServer({ requestTimeout: 15 * 60 * 1000 }, async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', csp)
    res.setHeader('Cache-Control', 'no-cache')
    try {
      await route(req, res)
    } catch (error) {
      if (res.destroyed || req.aborted) return
      if (res.headersSent) return res.destroy()
      // 仍在上传时直接断开 socket 可能导致客户端只收到连接重置，读不到 413。
      if (!req.complete) req.resume()
      if (error instanceof HttpError) return sendJSON(res, { error: error.message }, error.status)
      console.error('处理请求失败', error)
      sendJSON(res, { error: '服务器出错，请稍后重试' }, 500)
    }
  })
  server.once('close', () => catalog.close())
  return server
}

// Node 24.0 和 24.1 尚未提供 import.meta.main。
if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))) {
  const config = join(project, '.env')
  if (existsSync(config)) process.loadEnvFile(config)
  const { HOST = '127.0.0.1', PORT = '8787', NODE_ENV, DATA_DIR, SEED_DEMO, ADMIN_PASSWORD, PUBLIC_ORIGIN } = process.env
  const production = NODE_ENV === 'production'
  const port = Number(PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须在 1 到 65535 之间')
  const server = createApp({
    production, password: ADMIN_PASSWORD, publicOrigin: PUBLIC_ORIGIN,
    dataDir: resolve(project, DATA_DIR || 'data'),
    seed: SEED_DEMO === undefined ? !production : SEED_DEMO === '1'
  })
  server.listen(port, HOST, () => {
    const host = HOST.includes(':') ? '[' + HOST + ']' : HOST
    const base = PUBLIC_ORIGIN?.replace(/\/$/, '') || `http://${host}:${port}`
    console.log(`播放页 ${base}/\n管理后台 ${base}/admin`)
  })
}
