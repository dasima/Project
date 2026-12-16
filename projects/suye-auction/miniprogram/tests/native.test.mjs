import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { startServer } from '../../server/index.mjs'
import { DEFAULT_STEPS as steps } from '../../server/bidding.mjs'

const require = createRequire(import.meta.url)
const { money, date, countdown, changePrice, validPrice, readyStep } = require('../lib/business')
const app = { globalData: { clockOffset: 0 } }
const memory = new Map()
const actions = []
const requests = []
let instance
const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8')
const options = JSON.parse(read('app.json'))
const definitions = new Map()

before(async () => {
  instance = await startServer({ port: 0, filename: ':memory:', demo: true, redisUrl: '' })
  globalThis.getApp = () => app
  globalThis.wx = {
    getStorageSync: key => memory.get(key),
    setStorageSync: (key, val) => memory.set(key, val),
    removeStorageSync: key => memory.delete(key),
    showToast: ({ title }) => actions.push(title),
    showModal({ title, success }) { actions.push(title); success({ confirm: true }) },
    navigateTo({ url }) { actions.push(url) },
    navigateBack({ success }) { actions.push('back'); success?.() },
    redirectTo({ url, success }) { actions.push(url); success?.() },
    setNavigationBarTitle() {},
    createCanvasContext() { return new Proxy({}, { get: () => () => {} }) },
    createSelectorQuery() { return { in() { return this }, select() { return this }, boundingClientRect() {},
      exec(fn) { fn([{height: 260}, {height: 800}]) } } },
    canvasToTempFilePath({ success }) { success({ tempFilePath: 'wxfile://test' }) },
    getFileSystemManager() { return { readFileSync: () => readFileSync(new URL('../images/home.png', import.meta.url)).toString('base64') } },
    async request({ url, method, header, data, success, fail }) {
      const path = new URL(url)
      requests.push(method + ' ' + path.pathname + path.search)
      try {
        const r = await fetch(instance.url + path.pathname + path.search, {
          method, headers: header, body: data === undefined ? undefined : JSON.stringify(data)
        })
        success({ statusCode: r.status, data: await r.json() })
      } catch (e) { fail(e) }
    }
  }
  for (const path of options.pages) {
    globalThis.Page = page => definitions.set(path, page)
    require('../' + path + '.js')
  }
})
after(async () => { await instance?.close() })
const { api, login } = require('../lib/api')

function page(name) {
  const def = definitions.get('pages/' + name + '/index')
  return { ...def, data: structuredClone(def.data),
    setData(patch, done) {
      for (const [key, value] of Object.entries(patch)) {
        const path = key.split('.')
        let cur = this.data
        while (path.length > 1) cur = cur[path.shift()]
        cur[path[0]] = value
      }
      done?.()
    }
  }
}
const event = (dataset, value) => ({ currentTarget: { dataset }, detail: { value } })

test('全部原生路由、页面四件套、Tab 图标与事件处理器存在', () => {
  assert.equal(definitions.size, 7)
  for (const [name, def] of definitions) {
    JSON.parse(read(name + '.json'))
    assert.ok(read(name + '.wxss').length)
    const markup = read(name + '.wxml')
    for (const [, method] of markup.matchAll(/(?:bind|catch)[a-z:]+="(\w+)"/g)) {
      assert.equal(typeof def[method], 'function', name + '/' + method)
    }
    for (const [, pagePath] of markup.matchAll(/url="\/(pages\/[a-z]+\/index)/g)) assert.ok(definitions.has(pagePath))
    if (markup.includes('is="error"')) assert.equal(typeof def.refresh, 'function')
  }
  for (const route of options.tabBar.list) {
    assert.ok(definitions.has(route.pagePath))
    assert.ok(read(route.iconPath).length > 0)
    assert.ok(read(route.selectedIconPath).length > 0)
  }
})

test('阶梯边界、手动输入、防止超额、北京时间与向上取整倒计时', () => {
  assert.equal(money(18000), '18,000')
  assert.equal(date(Date.UTC(2026,11,15,16,2,6), true), '12月16日 00:02:06')
  assert.equal(countdown(10001), '00 : 00 : 11')
  assert.equal(countdown(-1), '00 : 00 : 00')
  assert.equal(changePrice(steps, 4950, 5000, false), 4950)
  assert.equal(changePrice(steps, 4950, 5000, true), 5100)
  assert.equal(changePrice(steps, 4995, 5045, false), 4995)
  assert.equal(changePrice(steps, 4995, 5045, true), 5145)
  assert.equal(changePrice(steps, 9900, 10000, true), 10200)
  for (const val of ['-1', '5.0', '', '5a', '5150', '5101', '5000000000', ' 5000']) {
    assert.equal(validPrice(steps, 5000, val), false, val)
  }
  assert.equal(validPrice(steps, 0, 0), true)
  assert.equal(validPrice(steps, 5000, 5100), true)
  assert.equal(readyStep({ verified: true, phone: '1', email: 'a', address: 'b', signed: false, vip: true }, [], 's'), 'sign')
})

test('真实 HTTP 图录排序、搜索、首看与轮询、关注和足迹', async () => {
  await login('buyer')
  const home = page('home')
  await home.refresh()
  assert.equal(home.data.lots.length, 8)
  assert.equal(home.data.slides.length, 3)
  home.sort(event({ key: 'price' }))
  assert.ok(home.data.lots.every((lot, i, arr) => !i || arr[i - 1].price >= lot.price))
  home.search(event({}, 'LOT 005'))
  assert.equal(home.data.lots[0].id, '5')
  const lot = page('lot')
  lot.onLoad({ id: '5' })
  await lot.refresh()
  const views = lot.data.lot.views
  await lot.refresh(true)
  assert.equal(lot.data.lot.views, views)
  assert.equal(lot.data.images.length, 8)
  await lot.follow()
  const watch = page('watch')
  await watch.refresh()
  assert.ok(watch.data.items.some(i => i.id === '5'))
  watch.select(event({ tab: 'history' }))
  assert.ok(watch.data.items.some(i => i.id === '5'))
  const help = page('help')
  await help.onLoad({ topic: 'notice' })
  assert.ok(help.data.text)
  await help.onLoad({ topic: 'steps' })
  assert.equal(help.data.bands.length, 10)
})

test('首次出价转登记，读完手签、勾选模拟缴纳，返回后仍需手动确认', async () => {
  await login('new')
  const lot = page('lot')
  lot.onLoad({ id: '5' })
  await lot.refresh()
  await lot.bid()
  assert.ok(actions.includes('/pages/join/index?lot=5'))
  const join = page('join')
  await join.onLoad({ lot: '5' })
  assert.equal(join.data.step, 'profile')
  join.fill()
  await join.save()
  assert.equal(join.data.step, 'sign')
  await join.sign()
  assert.equal(requests.filter(q => q === 'POST /api/sign').length, 0)
  join.read()
  join.start({ touches: [{x: 1, y: 2}] })
  join.move({ touches: [{x: 99, y: 4}] })
  join.end()
  await join.sign()
  assert.equal(join.data.step, 'deposit')
  await join.deposit()
  assert.equal(requests.filter(q => q === 'POST /api/deposit').length, 0)
  join.check(event({}, ['yes']))
  await join.deposit()
  assert.equal(join.data.step, 'ready')
  assert.ok(actions.includes('back'))
  assert.equal(requests.filter(q => q === 'POST /api/lots/5/bid').length, 0)
  lot.choose(event({ type: 'proxy' }))
  lot.input(event({}, '5150'))
  await lot.bid()
  assert.equal(requests.filter(q => q === 'POST /api/lots/5/bid').length, 0)
  lot.input(event({}, '5300'))
  await lot.bid()
  assert.equal(lot.data.lot.price, 5000)
  assert.equal(lot.data.mine.limit, 5300)
  assert.equal(lot.data.bids.length, 1)
  const count = actions.length
  await lot.cancel()
  assert.equal(actions.length, count + 1)
  assert.equal(lot.data.mine.limit, null)
  assert.equal(lot.data.bids.length, 1)
  assert.equal(lot.data.lot.price, 5000)
  const registers = await api('/me')
  assert.ok(registers.user.signed)
  assert.equal(registers.deposits[0].status, 'frozen')
})

test('VIP 免保、账户隔离、送拍记录、模拟订单支付', async () => {
  await login('vip')
  const join = page('join')
  await join.onLoad({})
  assert.equal(join.data.step, 'ready')
  const mine = page('mine')
  await mine.refresh()
  assert.equal(mine.data.user.vip, true)
  assert.equal(mine.data.deposits, 0)
  const submit = page('records')
  submit.onLoad({ tab: 'submit' })
  await submit.refresh()
  submit.input(event({ key: 'title' }, '演示玉佩'))
  submit.input(event({ key: 'description' }, '仅用于测试'))
  await submit.submit()
  assert.equal((await api('/me')).consignments[0].title, '演示玉佩')
  await login('buyer')
  const orders = page('records')
  orders.onLoad({ tab: 'orders' })
  await orders.refresh()
  const order = orders.data.list.find(o => o.status === 'pending')
  await orders.pay(event({ id: order.id }))
  assert.equal(orders.data.list.find(o => o.id === order.id).status, 'paid')
  assert.equal((await api('/me')).consignments.length, 0)
})

test('委托核算单支持分、金额分组、单号和备注，兼容仅有进度的旧记录并隔离账户', async () => {
  await login('vip')
  for (const title of ['核算用玉牌', '无明细旧委托']) {
    await api('/consignments', { title, phone: '13800000001', description: '演示核算' })
  }
  const records = (await api('/me')).consignments
  const actual = records.find(c => c.title === '核算用玉牌')
  const legacy = records.find(c => c.title === '无明细旧委托')
  const { token } = await instance.app.request('POST', '/api/demo/login', { role: 'admin' })
  const update = (id, body) => instance.app.request('POST', '/api/admin/consignments/' + id + '/status', body, token)
  await update(actual.id, { status: '已结算', settlement: {
    hammer: 16888.09, commission: 1250.05, expenses: 0, reference: 'WX-TEST-2026-01', note: '测试备注'
  } })
  instance.app.run("UPDATE consignments SET status='已结算' WHERE id=?",legacy.id)
  for (const tab of ['consignments', 'settled']) {
    const screen = page('records')
    screen.onLoad({ tab })
    await screen.refresh()
    const bill = screen.data.list.find(c => c.id === actual.id).statement
    assert.equal(bill.hammer, '¥16,888.09')
    assert.equal(bill.commission, '¥1,250.05')
    assert.equal(bill.expenses, '¥0.00')
    assert.equal(bill.net, '¥15,638.04')
    assert.equal(bill.reference, 'WX-TEST-2026-01')
    assert.equal(bill.note, '测试备注')
    assert.match(bill.time, /年.*月.*日 .*:.*:/)
    assert.equal(screen.data.list.find(c => c.id === legacy.id).statement, null)
    if (tab === 'settled') assert.ok(screen.data.list.every(c => c.status === '已结算'))
    await login('buyer')
    await screen.refresh()
    assert.ok(!screen.data.list.some(c => c.id === actual.id))
    await login('vip')
  }
  assert.match(read('pages/records/index.wxml'), /仅核算 · 未打款/)
})
