import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HttpError } from './http.mjs'

const lifetime = 12 * 60 * 60
const digest = value => createHash('sha256').update(value, 'utf8').digest()

function loadPassword(data, production, password) {
  if (production && (!password || password.trim().length < 12)) {
    throw new Error('生产环境请设置至少 12 个字符的 ADMIN_PASSWORD')
  }
  if (password) return password
  const file = join(data, 'admin-password.txt')
  if (!existsSync(file)) {
    writeFileSync(file, randomBytes(18).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 })
  }
  const saved = readFileSync(file, 'utf8').trim()
  if (!saved) throw new Error('本地管理密码文件为空，请设置 ADMIN_PASSWORD')
  console.log('本地管理密码保存在 ' + file)
  return saved
}

export function createAuth({ data, production, password, publicOrigin }) {
  let origin
  if (publicOrigin) {
    const address = new URL(publicOrigin)
    if (!['http:', 'https:'].includes(address.protocol) || address.href !== address.origin + '/') {
      throw new Error('PUBLIC_ORIGIN 只能包含协议、主机名和可选端口')
    }
    origin = address.origin
  }
  const secure = origin?.startsWith('https://')
  if (production && !secure) throw new Error('生产环境必须配置 HTTPS 的 PUBLIC_ORIGIN')
  const expected = digest(loadPassword(data, production, password))
  const name = secure ? '__Host-drama_session' : 'drama_session'
  const sessions = new Map()
  const failures = new Map()

  function cookie(token, seconds) {
    return `${name}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure ? '; Secure' : ''}`
  }

  function tokenOf(req) {
    return (req.headers.cookie || '').split(';').map(part => part.trim())
      .find(part => part.startsWith(name + '='))?.slice(name.length + 1)
  }

  function prune(now) {
    for (const [key, expires] of sessions) if (expires <= now) sessions.delete(key)
    for (const [ip, entry] of failures) if (entry.until <= now) failures.delete(ip)
  }

  return {
    verifyOrigin(req) {
      const allowed = origin || 'http://' + req.headers.host
      const site = req.headers['sec-fetch-site']
      if ((req.headers.origin && req.headers.origin !== allowed) || (site && site !== 'same-origin' && site !== 'none')) {
        throw new HttpError(403, '请求来源不匹配，请从本站后台操作')
      }
    },
    authenticated(req) {
      return (sessions.get(tokenOf(req)) || 0) > Date.now()
    },
    login(req, res, password) {
      const now = Date.now()
      prune(now)
      const ip = req.socket.remoteAddress
      const entry = failures.get(ip) || { count: 0, until: now + 10 * 60 * 1000 }
      if (entry.count >= 8) {
        res.setHeader('Retry-After', Math.ceil((entry.until - now) / 1000))
        throw new HttpError(429, '登录尝试过多，请稍后再试')
      }
      if (typeof password !== 'string' || !timingSafeEqual(expected, digest(password))) {
        entry.count++
        failures.set(ip, entry)
        throw new HttpError(401, '管理密码有误')
      }
      failures.delete(ip)
      sessions.delete(tokenOf(req))
      const token = randomBytes(32).toString('base64url')
      sessions.set(token, now + lifetime * 1000)
      res.setHeader('Set-Cookie', cookie(token, lifetime))
    },
    logout(req, res) {
      sessions.delete(tokenOf(req))
      res.setHeader('Set-Cookie', cookie('', 0))
    }
  }
}
