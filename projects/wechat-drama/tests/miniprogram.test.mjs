import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const root = new URL('../miniprogram/', import.meta.url)
const load = createRequire(new URL('app.js', root))
const history = load('./utils/history.js')
const { apiBase } = load('./config.js')
const base = apiBase.replace(/\/+$/, '')
const read = file => readFileSync(new URL(file, root), 'utf8')
const signal = (token, detail = {}) => ({ currentTarget: { dataset: { token } }, detail })
const tap = dataset => ({ currentTarget: { dataset } })

function page(path) {
  const file = load.resolve('./' + path + '.js')
  delete load.cache[file]
  let definition
  globalThis.Page = config => { definition = config }
  load(file)
  return { ...definition, setData(update) { Object.assign(this.data, update) } }
}

const station = {
  id: 5, title: '车站', category: '悬疑', episodeCount: 2,
  cover: '/demo/station.jpg', description: '来自明天的车票',
  episodes: [
    { id: 7, title: '误车', url: '/demo/one.mp4' },
    { id: 8, title: '第 2 集', url: 'https://video.example.org/two.mp4' }
  ]
}
const calls = []
beforeEach(() => {
  calls.length = 0
  let storage
  globalThis.wx = {
    request({ url, success }) {
      if (url === base + '/api/dramas/5') return success({ statusCode: 200, data: { item: station } })
      if (url === base + '/api/dramas') return success({ statusCode: 200, data: {
        items: [station, { id: 8, title: '星河', category: '科幻', episodeCount: 1, cover: '/uploads/star.jpg' }]
      } })
      success({ statusCode: 404, data: { error: '短剧不存在或已下架' } })
    },
    getWindowInfo: () => ({ windowWidth: 390, statusBarHeight: 40 }),
    getMenuButtonBoundingClientRect: () => ({ left: 293, top: 46, height: 32 }),
    stopPullDownRefresh() {}, pageScrollTo() {}, setNavigationBarTitle() {},
    showModal({ success }) { success({ confirm: true }) },
    getStorageSync: () => storage, setStorageSync(key, data) { storage = data },
    removeStorageSync() { storage = undefined },
    navigateTo({ url, complete }) { calls.push(url); complete() },
    createVideoContext(id) {
      return { pause: () => calls.push('pause:' + id), play: () => calls.push('play:' + id) }
    }
  }
})
afterEach(() => {
  delete globalThis.wx
  delete globalThis.Page
})

test('小程序配置、页面文件和 WXML 绑定的处理函数一致', () => {
  const app = JSON.parse(read('app.json'))
  const project = JSON.parse(read('project.config.json'))
  assert.equal(project.compileType, 'miniprogram')
  assert.equal(project.miniprogramRoot, './')
  assert.deepEqual(app.pages, ['pages/home/home', 'pages/player/player'])
  JSON.parse(read(app.sitemapLocation))
  for (const path of app.pages) {
    const definition = page(path)
    JSON.parse(read(path + '.json'))
    assert.ok(read(path + '.wxss').length)
    const wxml = read(path + '.wxml')
    for (const [, method] of wxml.matchAll(/\b(?:bind|catch):?\w+="(\w+)"/g)) {
      assert.equal(typeof definition[method], 'function', path + ' 缺少 ' + method)
    }
  }
})

test('首页搜索、分类、导航、观看记录与清空', async () => {
  const home = page('pages/home/home')
  home.onLoad()
  assert.deepEqual(home.data.nav, { status: 40, height: 44, right: 103 })
  history.write({ dramaId: '5', episodeId: 7, index: 0, seconds: 6, duration: 12 })
  await home.load()
  assert.equal(home.data.recent[0].progress, 50)
  assert.equal(home.data.featured[0].cover, base + '/demo/station.jpg')
  home.selectCategory(tap({ value: '科幻' }))
  assert.deepEqual(home.data.items.map(item => item.id), [8])
  home.setMode(tap({ mode: 'search' }))
  home.search({ detail: { value: '明天' } })
  assert.deepEqual(home.data.items.map(item => item.id), [5])
  home.play(tap({ id: 5 }))
  assert.deepEqual(calls, ['/pages/player/player?id=5'])
  home.setMode(tap({ mode: 'history' }))
  home.clearHistory()
  assert.deepEqual(home.data.recent, [])
})

test('本地与 HTTPS 片源、连续播放、过期事件隔离、完结重播', async () => {
  const player = page('pages/player/player')
  await player.onLoad({ id: '5' })
  assert.equal(player.data.players[0].url, base + '/demo/one.mp4')
  player.onPlay(signal(1))
  player.onTimeUpdate(signal(1, { currentTime: 3.7, duration: 12 }))
  player.onHide()
  assert.equal(history.list()[0].seconds, 3)
  player.onShow()
  assert.deepEqual(calls, ['pause:video1', 'play:video1'])
  player.onEnded(signal(1))
  assert.equal(player.data.index, 1)
  assert.equal(player.data.players[0].url, station.episodes[1].url)
  assert.equal(player.data.label, '第 2 集')
  assert.deepEqual(history.resume(station), { index: 1, seconds: 0 })
  player.onPlay(signal(2))
  player.onEnded(signal(1))
  player.onVideoError(signal(1))
  assert.equal(player.data.players[0].token, 2)
  player.onEnded(signal(2))
  player.onUnload()
  assert.equal(player.data.ended, true)
  assert.equal(history.list()[0].finished, true)
  assert.deepEqual(history.resume(station), { index: 0, seconds: 0 })
  const again = page('pages/player/player')
  await again.onLoad({ id: '5' })
  assert.equal(again.data.index, 0)
})

test('手选分集、暂停、播放失败重试、重新进入、后台调整顺序后按分集 ID 续播', async () => {
  const player = page('pages/player/player')
  await player.onLoad({ id: '5' })
  player.toggleList()
  assert.equal(player.data.expanded, true)
  player.choose(tap({ index: 1 }))
  player.onPlay(signal(2))
  player.onTimeUpdate(signal(2, { currentTime: 26.8, duration: 88 }))
  player.onPause(signal(2))
  player.onHide()
  player.onShow()
  assert.deepEqual(calls, [])
  player.onVideoError(signal(2))
  assert.equal(player.data.mediaError, true)
  player.retry()
  assert.equal(player.data.players[0].start, 26)
  player.onUnload()
  const next = page('pages/player/player')
  await next.onLoad({ id: '5' })
  assert.equal(next.data.index, 1)
  assert.equal(next.data.players[0].start, 26)
  const reversed = { ...station, episodes: station.episodes.toReversed() }
  assert.deepEqual(history.resume(reversed), { index: 0, seconds: 26 })
  assert.deepEqual(history.resume({ ...station, episodes: station.episodes.slice(0, 1) }), { index: 0, seconds: 0 })
})

test('下架、断网、重试与空列表有明确的页面状态', async () => {
  const player = page('pages/player/player')
  await player.onLoad({ id: '404' })
  assert.match(player.data.error, /下架/)
  const home = page('pages/home/home')
  wx.request = ({ fail }) => fail()
  await home.load()
  assert.match(home.data.error, /网络/)
  wx.request = ({ success }) => success({ statusCode: 200, data: { items: [] } })
  await home.load()
  assert.equal(home.data.error, '')
  assert.equal(home.data.loading, false)
  assert.deepEqual(home.data.featured, [])
})

test('页面已退出时忽略迟到的网络响应，存储不可写仍可播放', async () => {
  const player = page('pages/player/player')
  let reply
  wx.request = ({ success }) => { reply = success }
  const pending = player.onLoad({ id: '5' })
  player.onUnload()
  reply({ statusCode: 200, data: { item: station } })
  await pending
  assert.deepEqual(player.data.players, [])
  wx.getStorageSync = () => { throw new Error('blocked') }
  wx.setStorageSync = () => { throw new Error('full') }
  assert.deepEqual(history.resume(station), { index: 0, seconds: 0 })
  assert.doesNotThrow(() => history.write({ dramaId: 5, episodeId: 8, index: 1, seconds: 4 }))
})
