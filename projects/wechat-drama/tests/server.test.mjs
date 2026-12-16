import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../server/index.mjs'

const password = 'test-only-random-secret'
const draft = { title: '新剧' }
const sample = {
  title: '旧车站', description: '列车已到站。', category: '都市',
  cover: '/demo/cover.jpg', sortOrder: 5, published: true,
  episodes: [{ title: '出发', url: '/demo/1.mp4' }, { title: '归途', url: 'https://example.org/2.mp4' }]
}
// 测试字节签名、上传和拖动进度条所需的分段请求。无需依赖真实片源。
const video = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex')
const image = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex')

async function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wechat-drama-test-'))
  const demo = join(root, 'demo')
  const web = join(root, 'web')
  mkdirSync(demo)
  mkdirSync(web)
  writeFileSync(join(demo, 'catalog.json'), JSON.stringify([sample]))
  writeFileSync(join(demo, '1.mp4'), video)
  writeFileSync(join(demo, 'cover.jpg'), image)
  writeFileSync(join(web, 'index.html'), '剧场')
  writeFileSync(join(web, 'admin.html'), '后台')
  let server, base
  async function stop() {
    if (!server?.listening) return
    const stopped = once(server, 'close')
    server.close()
    await stopped
  }
  async function restart() {
    await stop()
    server = createApp({ root, password, ...options })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    base = 'http://127.0.0.1:' + server.address().port
  }
  t.after(async () => {
    await stop()
    rmSync(root, { force: true, recursive: true })
  })
  await restart()
  function request(path, options = {}) { return fetch(base + path, options) }
  function call(path, method = 'GET', body, cookie, headers = {}) {
    return request(path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }
    })
  }
  async function login(value = password) {
    const resp = await call('/api/admin/login', 'POST', { password: value }, '', {
      Origin: options.publicOrigin || base, 'Sec-Fetch-Site': 'same-origin'
    })
    assert.equal(resp.status, 200)
    const header = resp.headers.get('set-cookie')
    assert.match(header, /HttpOnly; SameSite=Strict/)
    if (options.production) assert.match(header, /; Secure/)
    return header.split(';')[0]
  }
  return { root, request, call, login, restart }
}

test('权限、跨站请求校验与退出登录', async t => {
  const { call, login } = await fixture(t)
  assert.equal((await call('/api/admin/dramas')).status, 401)
  assert.equal((await call('/api/admin/upload?kind=video', 'POST')).status, 401)
  assert.equal((await call('/api/admin/login', 'POST', { password: 'wrong' })).status, 401)
  assert.equal((await call('/api/admin/login', 'POST', { password }, '', { Origin: 'https://example.com' })).status, 403)
  const cookie = await login()
  const session = () => call('/api/admin/session', 'GET', undefined, cookie).then(r => r.json())
  assert.deepEqual(await session(), { authenticated: true })
  assert.equal((await call('/api/admin/dramas/1', 'DELETE', undefined, cookie, { 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  assert.equal((await call('/api/dramas/1', 'DELETE', undefined, cookie)).status, 405)
  assert.equal((await call('/api/admin/logout', 'POST', undefined, cookie)).status, 200)
  assert.deepEqual(await session(), { authenticated: false })
  assert.equal((await call('/api/admin/dramas', 'POST', draft, cookie)).status, 401)
})

test('同一客户端频繁输错密码会被暂时限制', async t => {
  const { call } = await fixture(t)
  for (let i = 0; i < 8; i++) {
    assert.equal((await call('/api/admin/login', 'POST', { password: 'wrong' })).status, 401)
  }
  const resp = await call('/api/admin/login', 'POST', { password })
  assert.equal(resp.status, 429)
  assert.ok(Number(resp.headers.get('retry-after')) > 0)
})

test('草稿、上架排序、换集、事务回滚、下架和重启持久化', async t => {
  const { call, login, restart } = await fixture(t)
  const cookie = await login()
  const list = () => call('/api/dramas').then(r => r.json()).then(body => body.items)
  const original = await list()
  assert.equal(original.length, 1)
  assert.equal(original[0].episodeCount, 2)
  assert.equal('episodes' in original[0], false)
  const create = await call('/api/admin/dramas', 'POST', draft, cookie)
  assert.equal(create.status, 201)
  const { item: created } = await create.json()
  const path = '/api/admin/dramas/' + created.id
  assert.equal((await call('/api/dramas/' + created.id)).status, 404)
  assert.deepEqual(await list(), original)
  const update = body => call(path, 'PUT', body, cookie)
  const { item: published } = await (await update({ ...sample, ...draft, sortOrder: 10 })).json()
  assert.deepEqual((await list()).map(i => i.title), [draft.title, sample.title])
  const reversed = published.episodes.toReversed()
  const { item: reordered } = await (await update({ ...published, episodes: reversed })).json()
  assert.deepEqual(reordered.episodes, reversed)
  const conflict = await update({ ...published, title: '错误的剧名', episodes: [reversed[0], reversed[0]] })
  assert.equal(conflict.status, 400)
  const detail = await (await call('/api/dramas/' + created.id)).json()
  assert.deepEqual(detail.item, reordered)
  await update({ ...reordered, published: false })
  assert.deepEqual(await list(), original)
  await restart()
  assert.deepEqual(await list(), original)
  assert.equal((await call(path, 'GET', undefined, cookie)).status, 401)
  const nextCookie = await login()
  const all = await (await call('/api/admin/dramas', 'GET', undefined, nextCookie)).json()
  assert.equal(all.items.length, 2)
  for (const item of all.items) {
    assert.equal((await call('/api/admin/dramas/' + item.id, 'DELETE', undefined, nextCookie)).status, 200)
  }
  await restart()
  assert.deepEqual(await list(), [])
})

test('拒绝不完整、越权或格式错误的数据', async t => {
  const { call, login, request } = await fixture(t)
  const cookie = await login()
  const create = body => call('/api/admin/dramas', 'POST', body, cookie)
  for (const invalid of [
    {}, { title: '  ' }, { ...sample, published: 'false' }, { ...sample, episodes: [] },
    { ...sample, sortOrder: 1.5 }, { ...sample, title: '剧'.repeat(81) },
    { ...sample, cover: '' }, { ...sample, cover: 'http://example.com/cover.jpg' },
    { ...sample, cover: '/demo/../data/password.jpg' }, { ...sample, cover: '/demo/no-such-file.jpg' },
    { ...sample, episodes: [{ url: '/demo/cover.jpg' }] }, { ...sample, episodes: [{ url: 'javascript:void(0)' }] },
    { ...sample, episodes: [{ ...sample.episodes[0], id: 1 }] }
  ]) {
    const response = await create(invalid)
    assert.equal(response.status, 400)
    assert.ok((await response.json()).error)
  }
  const bad = await request('/api/admin/dramas', { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: '[{' })
  assert.equal(bad.status, 400)
  assert.equal((await call('/api/admin/dramas', 'GET', undefined, cookie).then(r => r.json())).items.length, 1)
})

test('本地文件分段读取、HEAD、前后台路由与敏感文件隔离', async t => {
  const { request } = await fixture(t)
  assert.equal(await (await request('/')).text(), '剧场')
  for (const path of ['/admin', '/admin/']) assert.equal(await (await request(path)).text(), '后台')
  for (const path of ['/.env', '/data/admin-password.txt', '/demo/catalog.json', '/server/index.mjs', '/demo/%2F..%2Fadmin.html']) {
    assert.equal((await request(path)).status, 404)
  }
  const head = await request('/demo/1.mp4', { method: 'HEAD' })
  assert.equal(head.headers.get('accept-ranges'), 'bytes')
  assert.equal(head.headers.get('content-type'), 'video/mp4')
  assert.equal(head.headers.get('content-length'), String(video.length))
  assert.equal(await head.text(), '')
  for (const [value, start, end] of [['0-3', 0, 3], ['-4', 20, 23], ['7-', 7, 23], ['22-999', 22, 23]]) {
    const part = await request('/demo/1.mp4', { headers: { Range: 'bytes=' + value } })
    assert.equal(part.status, 206)
    assert.equal(part.headers.get('content-range'), `bytes ${start}-${end}/24`)
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), video.subarray(start, end + 1))
  }
  for (const value of ['24-', '10-4', '-', '-0', '1-2,7-10']) {
    const resp = await request('/demo/1.mp4', { headers: { Range: 'bytes=' + value } })
    assert.equal(resp.status, 416)
    assert.equal(resp.headers.get('content-range'), 'bytes */24')
  }
})

test('大文件流式上传、格式校验、上架前预览与下架后访问控制', async t => {
  const { root, request, login, call } = await fixture(t, { seed: false })
  const cookie = await login()
  const upload = (kind, type, body) => request('/api/admin/upload?kind=' + kind, {
    method: 'POST', headers: { cookie, 'Content-Type': type }, body
  })
  assert.equal((await upload('cover', 'image/svg+xml', '<svg/>')).status, 415)
  assert.equal((await upload('video', 'video/mp4', image)).status, 400)
  assert.equal((await upload('cover', 'image/png', '')).status, 400)
  assert.equal((await upload('cover', 'image/jpeg', Buffer.alloc(8 * 1024 * 1024 + 1))).status, 413)
  assert.deepEqual(readdirSync(join(root, 'data', 'uploads')), [])
  const large = Buffer.concat([video, Buffer.alloc(1024 * 1024, 42)])
  const { url: cover } = await (await upload('cover', 'image/jpeg', image)).json()
  const { url } = await (await upload('video', 'video/mp4', large)).json()
  assert.match(cover, /^\/uploads\/.+\.jpg$/)
  assert.match(url, /^\/uploads\/.+\.mp4$/)
  assert.equal((await request(url)).status, 404)
  const preview = await request(url, { headers: { cookie } })
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), large)
  const { item } = await (await call('/api/admin/dramas', 'POST', { ...sample, cover, episodes: [{ url }] }, cookie)).json()
  assert.equal(item.episodes[0].title, '第 1 集')
  assert.equal((await request(cover)).status, 200)
  assert.equal((await request(url, { headers: { Range: 'bytes=0-1' } })).status, 206)
  await call('/api/admin/dramas/' + item.id, 'PUT', { ...item, published: false }, cookie)
  assert.equal((await request(cover)).status, 404)
  assert.equal((await request(url)).status, 404)
})

test('本地自动生成并复用管理密码，生产环境需要 HTTPS 和独立强密码', async t => {
  const { root, login, restart } = await fixture(t, { password: undefined })
  const saved = readFileSync(join(root, 'data', 'admin-password.txt'), 'utf8').trim()
  assert.ok(saved.length >= 20)
  await login(saved)
  await restart()
  await login(saved)
  const production = { root, production: true, publicOrigin: 'https://example.org' }
  assert.throws(() => createApp(production), /ADMIN_PASSWORD/)
  assert.throws(() => createApp({ ...production, password, publicOrigin: 'http://example.org' }), /PUBLIC_ORIGIN/)
  const prod = await fixture(t, { production: true, publicOrigin: 'https://example.org' })
  await prod.login()
  assert.deepEqual(await (await prod.request('/api/dramas')).json(), { items: [] })
})
