import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../server/index.mjs'

test('从随包片库初始化，校验网页、封面及每集 MP4 的首尾分段', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'zhenguang-demo-'))
  const server = createApp({ dataDir, password: 'sample-test-only' })
  t.after(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
    rmSync(dataDir, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const get = (path, options) => fetch('http://127.0.0.1:' + server.address().port + path, options)
  for (const path of ['/', '/admin', '/logo.svg', '/theater.js', '/theater.css', '/admin.js', '/admin.css']) {
    assert.equal((await get(path, { method: 'HEAD' })).status, 200, path)
  }
  const source = JSON.parse(readFileSync(new URL('../demo/catalog.json', import.meta.url), 'utf8'))
  const { items } = await (await get('/api/dramas')).json()
  assert.equal(items.length, source.length)
  assert.ok(items.length > 0)
  const videos = new Set()
  for (const summary of items) {
    const { item } = await (await get('/api/dramas/' + summary.id)).json()
    assert.equal(item.episodes.length, summary.episodeCount)
    assert.equal((await get(item.cover, { method: 'HEAD' })).status, 200)
    for (const ep of item.episodes) {
      assert.ok(!videos.has(ep.url), ep.url)
      videos.add(ep.url)
      const head = await get(ep.url, { headers: { Range: 'bytes=0-4095' } })
      assert.equal(head.status, 206, ep.url)
      assert.equal(head.headers.get('content-type'), 'video/mp4')
      const bytes = Buffer.from(await head.arrayBuffer())
      assert.equal(bytes.toString('ascii', 4, 8), 'ftyp')
      assert.ok(bytes.includes('moov'), '演示片需将 moov 元数据置于文件开头')
      assert.ok(bytes.includes('avc1'), '需为 H.264 演示片')
      const end = await get(ep.url, { headers: { Range: 'bytes=-1024' } })
      assert.equal(end.status, 206)
      assert.equal((await end.arrayBuffer()).byteLength, 1024)
    }
  }
})
