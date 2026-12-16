const { api, asset, now, warn } = require('../../lib/api')
const { date, lotInfo, countdown, money } = require('../../lib/business')
Page({
  data: {
    loading: true, lots: [], sortKey: 'no', direction: 1, query: '', showSession: false,
    filters: [{ key: 'no', name: '图录' }, { key: 'price', name: '价格' }, { key: 'bidCount', name: '出价' }, { key: 'views', name: '围观' }]
  },
  onShow() {
    this.refresh()
    this.tick = setInterval(() => this.updateClock(), 1000)
    this.poll = setInterval(() => this.refresh(), 12000)
  },
  onHide() { clearInterval(this.tick); clearInterval(this.poll) },
  onUnload() { this.onHide() },
  onPullDownRefresh() { this.refresh().finally(() => wx.stopPullDownRefresh()) },
  async refresh() {
    if (this.fetching) return
    this.fetching = true
    try {
      const { session, lots } = await api('/catalog')
      this.source = lots.map(l => lotInfo({ ...l, image: asset(l.image) }))
      const live = this.source.filter(l => l.status === 'live')
      const future = this.source.some(l => l.status === 'upcoming')
      this.target = live.length ? Math.min(...live.map(l => l.endAt)) : future ? session.startAt : 0
      this.setData({
        loading: false, error: '', session, total: lots.length, liveCount: live.length,
        stage: live.length ? '正在竞拍' : future ? '即将开拍' : '已结束',
        slides: [{ src: asset('/assets/hero.jpg'), label: session.title, id: null },
          ...this.source.slice(1, 3).map((l, i) => ({ src: asset('/assets/hero-' + (i + 2) + '.jpg'), label: l.title, id: l.id }))],
        start: date(session.startAt), end: date(session.endAt), deposit: money(session.deposit),
        bids: lots.reduce((s, l) => s + l.bidCount, 0)
      })
      this.updateClock()
      this.applySort()
    } catch (error) { this.setData({ error: error.message, loading: false }) }
    finally { this.fetching = false }
  },
  updateClock() {
    if (!this.target) return
    const left = this.target - now()
    this.setData({ left: left > 0 ? countdown(left) : '同步中' })
    if (left <= 0) this.refresh()
  },
  slideTap(e) {
    const id = e.currentTarget.dataset.id
    if (id) return wx.navigateTo({ url: '/pages/lot/index?id=' + encodeURIComponent(id) })
    this.setData({ showSession: true }, () => wx.pageScrollTo({ selector: '#session', duration: 250 }))
  },
  toggleSession() { this.setData({ showSession: !this.data.showSession }) },
  search(e) { this.setData({ query: e.detail.value }); this.applySort() },
  sort(e) {
    const sortKey = e.currentTarget.dataset.key
    const direction = sortKey === this.data.sortKey ? -this.data.direction : sortKey === 'no' ? 1 : -1
    this.setData({ sortKey, direction })
    this.applySort()
  },
  applySort() {
    const { query, sortKey, direction } = this.data
    const q = query.trim().toLowerCase()
    const lots = this.source.filter(l => (l.title + ' lot ' + l.no).toLowerCase().includes(q))
    lots.sort((a, b) => direction * (Number(a[sortKey]) - Number(b[sortKey])))
    this.setData({ lots })
  },
  map() {
    const s = this.data.session
    const fallback = () => wx.setClipboardData({ data: s.address, success: () => warn('已复制预展地址，请在地图中打开') })
    if (!Number.isFinite(s.lat) || !Number.isFinite(s.lng)) return fallback()
    wx.openLocation({ latitude: s.lat, longitude: s.lng, name: s.title, address: s.address, scale: 16, fail: fallback })
  },
  onShareAppMessage() { return { title: this.data.session.title, path: '/pages/home/index' } }
})
