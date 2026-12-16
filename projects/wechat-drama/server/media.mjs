import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { contentType, HttpError, readBody, serveFile } from './http.mjs'

const types = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2'
}
const images = new Set(['image/jpeg', 'image/png', 'image/webp'])
const validPath = /^\/(?:[a-z0-9_-][a-z0-9_.-]*\/)*[a-z0-9_-][a-z0-9_.-]*$/i
const uploaded = /^\/uploads\/[a-f\d-]{36}\.(?:jpg|png|webp|mp4)$/

function mediaLocation(path, dirs) {
  if (!validPath.test(path) || path.split('/').some(segment => segment.length > 255)) return null
  const mime = types[extname(path).toLowerCase()]
  if (!images.has(mime) && mime !== 'video/mp4') return null
  if (path.startsWith('/demo/')) return { mime, file: join(dirs.demo, path.slice(6)) }
  if (uploaded.test(path)) return { mime, file: join(dirs.uploads, path.slice(9)) }
  return null
}

// 外链由客户端直连。后端不抓取、不代理管理员提供的任意 URL。
export function verifyMedia(path, kind, dirs) {
  const label = kind === 'cover' ? '封面' : '视频'
  if (/^https:\/\//i.test(path) && !/[\s\\]/.test(path) && URL.canParse(path)) {
    const url = new URL(path)
    if (url.protocol === 'https:' && !url.username && !url.password) return
  }
  const local = mediaLocation(path, dirs)
  if (!local || (kind === 'cover' ? !images.has(local.mime) : local.mime !== 'video/mp4')) {
    throw new HttpError(400, `${label}请使用 HTTPS 地址或已上传的文件`)
  }
  if (!statSync(local.file, { throwIfNoEntry: false })?.isFile()) {
    throw new HttpError(400, `${label}文件不存在，请重新上传`)
  }
}

function checkHeader(head, mime) {
  if (head.length < 12) return false
  switch (mime) {
    case 'image/jpeg': return head.toString('hex', 0, 3) === 'ffd8ff'
    case 'image/png': return head.toString('hex', 0, 8) === '89504e470d0a1a0a'
    case 'image/webp': return head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP'
    case 'video/mp4': return head.toString('latin1', 4, 8) === 'ftyp' && head.readUInt32BE(0) >= 12
    default: return false
  }
}

export async function upload(req, kind, dirs) {
  const mime = contentType(req)
  if (kind !== 'cover' && kind !== 'video') throw new HttpError(400, '上传类型有误')
  if (kind === 'cover' && !images.has(mime)) throw new HttpError(415, '封面仅支持 JPG、PNG、WebP')
  if (kind === 'video' && mime !== 'video/mp4') throw new HttpError(415, '视频仅支持 MP4')
  const limit = (kind === 'video' ? 500 : 8) * 1024 * 1024
  const ext = Object.keys(types).find(key => types[key] === mime)
  const name = randomUUID() + ext
  const file = join(dirs.uploads, name)
  const temp = file + '.part'
  const stream = await open(temp, 'wx', 0o600)
  try {
    let head = Buffer.alloc(0)
    for await (const chunk of readBody(req, limit)) {
      if (head.length < 12) {
        head = Buffer.concat([head, chunk.subarray(0, 12 - head.length)])
        if (head.length === 12 && !checkHeader(head, mime)) {
          throw new HttpError(400, '文件内容与上传类型不符')
        }
      }
      await stream.writeFile(chunk)
    }
    if (head.length < 12) throw new HttpError(400, '文件为空或不完整')
    await stream.close()
    await rename(temp, file)
    return { url: '/uploads/' + name }
  } catch (error) {
    await stream.close().catch(() => {})
    await unlink(temp).catch(() => {})
    throw error
  }
}

export async function serveStatic(req, res, path, dirs, canRead) {
  if (path === '/') path = '/index.html'
  if (path === '/admin' || path === '/admin/') path = '/admin.html'
  const missing = new HttpError(404, '文件不存在')
  if (!validPath.test(path)) throw missing
  const mime = types[extname(path).toLowerCase()]
  if (!mime) throw missing
  if (path.startsWith('/uploads/') || path.startsWith('/demo/')) {
    const local = mediaLocation(path, dirs)
    if (!local) throw missing
    if (path.startsWith('/uploads/')) {
      if (!canRead(path)) throw missing
      res.setHeader('Cache-Control', 'private, no-store')
    }
    return serveFile(req, res, local.file, mime)
  }
  return serveFile(req, res, join(dirs.web, path.slice(1)), mime)
}
