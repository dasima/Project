const { api, asset } = require('../../lib/api')
const { lotInfo } = require('../../lib/business')
Page({
  data: { tab: 'live', items: [], loading: true },
  onShow() { this.refresh() },
  onPullDownRefresh() { this.refresh().finally(() => wx.stopPullDownRefresh()) },
  async refresh() {
    try {
      const [{ lots }, me] = await Promise.all([api('/catalog'), api('/me')])
      this.byId = new Map(lots.map(l => [l.id, lotInfo({ ...l, image: asset(l.image) })]))
      this.favorites = me.favorites
      this.history = me.history
      this.setData({ error: '', loading: false })
      this.filter()
    } catch (error) { this.setData({ error: error.message, loading: false }) }
  },
  select(e) { this.setData({ tab: e.currentTarget.dataset.tab }); this.filter() },
  filter() {
    const tab = this.data.tab
    const ids = tab === 'history' ? this.history : this.favorites
    this.setData({ items: ids.map(id => this.byId.get(id)).filter(l => l && (tab === 'history' || l.ended === (tab === 'ended'))) })
  }
})
