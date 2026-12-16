const { api, warn } = require('../../lib/api')
const { officialAccount, channelsId } = require('../../lib/config')
const titles = { notice: '拍卖须知', disclaimer: '免责声明', agreement: '素叶拍卖交易协议',
  steps: '竞价阶梯', service: '联系客服', follow: '关注我们', guide: '参拍指南' }
Page({
  data: { loading: true, links: Object.keys(titles).map(id => ({ id, label: titles[id] })) },
  onLoad({ topic }) {
    const title = titles[topic] || '帮助中心'
    this.setData({ topic: titles[topic] ? topic : '', title, officialAccount, channelsId })
    wx.setNavigationBarTitle({ title })
    return this.refresh()
  },
  async refresh() {
    try {
      const { session, agreement, steps, version } = await api('/catalog')
      const { topic } = this.data
      this.setData({
        error: '', loading: false, version, session,
        text: topic === 'agreement' ? agreement : session[topic] || '',
        bands: steps.map(([from, by], i) => ({ from, by, to: steps[i + 1] ? steps[i + 1][0] : null }))
      })
    } catch (error) { this.setData({ loading: false, error: error.message }) }
  },
  official() { if (officialAccount) wx.setClipboardData({ data: officialAccount }) },
  channels() {
    if (!channelsId) return
    if (!wx.openChannelsUserProfile) return warn('请升级微信后查看视频号')
    wx.openChannelsUserProfile({ finderUserName: channelsId, fail: () => warn('视频号暂时不可用') })
  }
})
