const { api, login, logout, warn, confirm, roles, role } = require('../../lib/api')
Page({
  data: { loading: true, roleNames: Object.values(roles) },
  onShow() { this.refresh() },
  onPullDownRefresh() { this.refresh().finally(() => wx.stopPullDownRefresh()) },
  async refresh() {
    try {
      const me = await api('/me')
      const u = me.user
      this.setData({
        error: '', loading: false, user: u, initial: u.nickname.slice(0, 1), roleName: roles[role()],
        avatar: wx.getStorageSync('suye-avatar-' + u.id) || '',
        pending: me.orders.filter(o => o.status === 'pending').length,
        favorites: me.favorites.length, messages: me.notifications.length, deposits: me.deposits.length
      })
    } catch (error) { this.setData({ error: error.message, loading: false }) }
  },
  async change(e) {
    const key = Object.keys(roles)[Number(e.detail.value)]
    this.setData({ loading: true })
    try { await login(key) } catch (error) { warn(error) }
    await this.refresh()
  },
  avatar(e) {
    const avatar = e.detail.avatarUrl
    if (!avatar) return
    wx.setStorageSync('suye-avatar-' + this.data.user.id, avatar)
    this.setData({ avatar })
  },
  avatarError() { this.setData({ avatar: '' }) },
  async close() {
    if (!await confirm('注销演示账号', '注销将清除当前账号资料、关注及足迹。此操作不可撤销，必要的交易凭证将保留。', '确认注销')) return
    try {
      await api('/account/close', {})
      wx.removeStorageSync('suye-avatar-' + this.data.user.id)
      logout()
      this.setData({ error: '此演示账户已注销，请在下方切换身份。', user: null, avatar: '' })
    } catch (error) { warn(error) }
  }
})
