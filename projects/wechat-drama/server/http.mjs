import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'

export class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function sendJSON(res, body, status = 200) {
  const payload = Buffer.from(JSON.stringify(body))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store'
  })
  res.end(payload)
}

export function contentType(req) {
  return (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
}

// 发生超限等错误时保留连接，先向客户端返回明确的错误信息。
export async function* readBody(req, limit) {
  const tooBig = new HttpError(413, '上传内容超出大小限制')
  if (Number(req.headers['content-length']) > limit) throw tooBig
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) throw tooBig
    yield chunk
  }
}

export async function readJSON(req, limit = 8 * 1024 * 1024) {
  if (contentType(req) !== 'application/json') throw new HttpError(415, '请使用 JSON 格式提交')
  const chunks = []
  for await (const chunk of readBody(req, limit)) chunks.push(chunk)
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'JSON 格式有误')
  }
}

// 微信 video 和浏览器在拖动进度条时会请求指定字节区间。
function byteRange(header, size) {
  if (!header) return null
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!parts || !size || (!parts[1] && !parts[2])) return false
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]))
  const end = parts[1] && parts[2] ? Math.min(size - 1, Number(parts[2])) : size - 1
  return start <= end ? { start, end } : false
}

export async function serveFile(req, res, file, mime) {
  const stats = await stat(file).catch(error => {
    if (['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'EINVAL'].includes(error.code)) return null
    throw error
  })
  if (!stats?.isFile()) throw new HttpError(404, '文件不存在')
  const { size } = stats
  const range = byteRange(req.headers.range, size)
  res.setHeader('Accept-Ranges', 'bytes')
  if (range === false) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Content-Length': 0 })
    return res.end()
  }
  if (range) res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
  res.writeHead(range ? 206 : 200, {
    'Content-Type': mime,
    'Content-Length': range ? range.end - range.start + 1 : size
  })
  if (req.method === 'HEAD' || !size) return res.end()
  await pipeline(createReadStream(file, range || {}), res)
}
