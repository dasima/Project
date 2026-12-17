const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const read = name => fs.readFileSync(path.join(__dirname, name), 'utf8')
const config = JSON.parse(read('project.config.json'))
assert.equal(config.setting.urlCheck, true)
const base = config.miniprogramRoot
const main = JSON.parse(read(base + 'app.json'))
const entry = base + main.pages[0]
JSON.parse(read(base + main.sitemapLocation))
JSON.parse(read(entry + '.json'))
vm.runInNewContext(read(base + 'app.js'), { App() {} })
let page
let depth = 1
let exit = 0
let back = 0
let next = 0
const handles = new Map()
vm.runInNewContext(read(entry + '.js'), {
  Page(p) { page = p },
  wx: { exitMiniProgram() { exit++ }, navigateBack() { back++ } },
  getCurrentPages: () => Array(depth),
  setTimeout: fn => { handles.set(++next, fn); return next },
  clearTimeout: key => handles.delete(key)
})
page.setData = values => Object.assign(page.data, values)
const openURL = new URL(page.data.url)
assert.equal(openURL.protocol, 'https:')
assert.equal(openURL.pathname, '/')
assert.equal(openURL.search, '?src=wechat')
assert(!openURL.hash && !openURL.username && !openURL.password)
const unknown = 'https://invalid.invalid/?token=not-a-real-token'
page.onLoad({ url: unknown })
assert.equal(page.data.url, openURL.href)
assert.equal(handles.size, 1)
page.onWebLoad()
assert.equal(handles.size, 0)
page.onWebError({ detail: { fullUrl: unknown } })
assert.equal(page.data.failed, true)
page.retry()
assert.equal(page.data.failed, false)
assert.equal(page.data.url, openURL.href)
handles.get(page.pending)()
assert.equal(page.data.failed, true)
page.retry()
page.onUnload()
assert.equal(handles.size, 0)
page.back()
depth = 2
page.back()
assert.equal(exit, 1)
assert.equal(back, 1)
const share = page.onShareAppMessage({ webViewUrl: unknown })
assert.equal(share.path, '/' + main.pages[0])
assert(fs.statSync(path.join(__dirname, base, share.imageUrl)).size > 0)
assert(!JSON.stringify(share).includes('token'))
const markup = read(entry + '.wxml')
for (const [, handler] of markup.matchAll(/bind:?\w+="(\w+)"/g)) {
  assert.equal(typeof page[handler], 'function')
}
assert(markup.includes('src="{{url}}"'))
console.log('WeChat shell checks passed: entry, timeout, retry, return, share, event handlers')
