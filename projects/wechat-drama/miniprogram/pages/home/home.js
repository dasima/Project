const api = require('../../utils/api')
const history = require('../../utils/history')

function navbar() {
  const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()
  const menu = wx.getMenuButtonBoundingClientRect()
  const status = info.statusBarHeight || 0
  const valid = menu && menu.height > 0 && menu.top >= status && menu.left > 0
  return {
    status,
    height: valid ? menu.height + 2 * (menu.top - status) : 44,
    right: valid ? info.windowWidth - menu.left + 6 : 102
  }
}

function match(items, category, query) {
  const keyword = query.trim().toLowerCase()
  return items.filter(it => (!category || it.category === category) &&
    (!keyword || [it.title, it.category, it.description].join(' ').toLowerCase().includes(keyword)))
    .map(({ id, title, cover, episodeCount }) => ({ id, title, cover, episodeCount }))
}

Page({
  data: {
    nav: { status: 0, height: 44, right: 102 },
    mode: 'home', featured: [], current: 0, items: [], recent: [],
    categories: [], category: '', query: '', loading: true, error: '', visible: false
  },

  onLoad() {
    this.setData({ nav: navbar() })
  },

  onResize() { this.setData({ nav: navbar() }) },

  onShow() {
    this.setData({ visible: true })
    if (this.catalog) this.syncHistory()
    if (!this.catalog || Date.now() - this.loadedAt > 60000) this.load()
  },

  onHide() { this.setData({ visible: false }) },
  onUnload() { this.closed = true },
  onPullDownRefresh() { this.load() },

  async load() {
    if (this.fetching) return
    this.fetching = true
    this.setData({ loading: !this.catalog, error: '' })
    try {
      const catalog = await api.catalog()
      if (this.closed) return
      this.loadedAt = Date.now()
      this.catalog = catalog
      const categories = [...new Set(catalog.map(item => item.category).filter(Boolean))]
      const category = categories.includes(this.data.category) ? this.data.category : ''
      this.setData({
        categories, category, loading: false, current: 0,
        featured: catalog.slice(0, 5), items: match(catalog, category, this.data.query)
      })
      this.syncHistory()
    } catch (err) {
      if (this.closed) return
      if (this.catalog) wx.showToast({ title: '刷新失败，请稍后重试', icon: 'none' })
      else this.setData({ loading: false, error: err.message })
    } finally {
      this.fetching = false
      if (!this.closed) wx.stopPullDownRefresh()
    }
  },

  syncHistory() {
    const byId = new Map((this.catalog || []).map(it => [String(it.id), it]))
    const recent = []
    for (const r of history.list()) {
      const drama = byId.get(String(r.dramaId))
      if (!drama) continue
      const complete = r.finished && r.index + 1 === drama.episodeCount
      const ep = Math.min(r.index + (r.finished ? 2 : 1), drama.episodeCount)
      recent.push({
        id: drama.id, title: drama.title, cover: drama.cover,
        label: complete ? '已看完' : '第 ' + ep + ' 集',
        progress: r.finished ? 100 : Math.min(100, Math.round(100 * r.seconds / r.duration) || 0),
        action: complete ? '重新播放' : '继续播放'
      })
    }
    this.setData({ recent })
  },

  setMode(event) {
    const mode = event.currentTarget.dataset.mode
    this.setData({ mode, query: '', category: '', current: 0, items: match(this.catalog || [], '', '') })
    wx.pageScrollTo({ scrollTop: 0, duration: 0 })
  },

  search(event) {
    const query = event.detail.value
    this.setData({ query, items: match(this.catalog || [], '', query) })
  },

  selectCategory(event) {
    const category = event.currentTarget.dataset.value
    this.setData({ category, items: match(this.catalog, category, '') })
  },

  changeSlide(event) { this.setData({ current: event.detail.current }) },
  goToSlide(event) { this.setData({ current: Number(event.currentTarget.dataset.index) }) },

  play(event) {
    const id = event.currentTarget.dataset.id
    if (this.navigating) return
    this.navigating = true
    wx.navigateTo({
      url: '/pages/player/player?id=' + encodeURIComponent(id),
      complete: () => { this.navigating = false }
    })
  },

  clearHistory() {
    wx.showModal({
      title: '清空观看记录？',
      content: '本机保存的所有播放进度也会被清除。',
      confirmText: '清空',
      confirmColor: '#e25227',
      success: result => {
        if (!result.confirm || this.closed) return
        if (history.clear()) this.syncHistory()
        else wx.showToast({ title: '清空失败，请重试', icon: 'none' })
      }
    })
  }
})
