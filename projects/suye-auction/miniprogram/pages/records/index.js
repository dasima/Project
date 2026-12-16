const { api, warn, confirm } = require('../../lib/api')
const { money, date } = require('../../lib/business')
const tabs = { orders: '订单管理', deposits: '保证金记录', submit: '征集送拍',
  consignments: '我的送拍', settled: '拍后结算', notifications: '站内消息' }
const states = { frozen: '冻结中', refunding: '退款中', refunded: '已退回', forfeited: '已扣除',
  pending: '待付款', paid: '已支付', closed: '已关闭', offline: '线下已付' }
function currency(value) {
  if (!Number.isFinite(value)) return '待核实'
  const [whole, fraction] = value.toFixed(2).split('.')
  return '¥' + money(whole) + '.' + fraction
}
function statement(s) {
  if (!s) return null
  const year = new Date(s.at + 8 * 3600000).getUTCFullYear()
  return {
    hammer: currency(s.hammer), commission: currency(s.commission),
    expenses: currency(s.expenses), net: currency(s.net),
    reference: s.reference, note: s.note || '无', time: s.at ? year + '年' + date(s.at, true) : '待核实'
  }
}
Page({
  data: { loading: true, list: [], busy: false, form: {} },
  onLoad(query) {
    const tab = tabs[query.tab] ? query.tab : 'orders'
    this.setData({ tab, title: tabs[tab] })
    wx.setNavigationBarTitle({ title: tabs[tab] })
  },
  onShow() { this.refresh() },
  onPullDownRefresh() { this.refresh().finally(() => wx.stopPullDownRefresh()) },
  async refresh() {
    try {
      const me = await api('/me')
      const { tab, form } = this.data
      const items = tab === 'settled' ? me.consignments.filter(c => c.settlement || c.status === '已结算') : me[tab] || []
      const list = items.map(r => ({ ...r, state: states[r.status] || r.status || '',
        statement: statement(r.settlement),
        total: money(r.amount), time: date(r.at, true), due: date(r.dueAt, true) }))
      this.setData({ error: '', loading: false, list, 'form.phone': form.phone || me.user.phone })
    } catch (error) { this.setData({ error: error.message, loading: false }) }
  },
  async pay(e) {
    if (this.data.busy) return
    const order = this.data.list.find(o => o.id === e.currentTarget.dataset.id)
    if (!order || order.status !== 'pending') return
    this.setData({ busy: true })
    try {
      if (!await confirm('模拟支付订单', order.title + '，应付 ¥' + order.total + '。演示环境不会真实扣款。', '模拟支付')) return
      await api('/orders/' + encodeURIComponent(order.id) + '/pay', {})
      warn('模拟支付成功')
    } catch (error) { warn(error) }
    finally { this.setData({ busy: false }); await this.refresh() }
  },
  input(e) { this.setData({ ['form.' + e.currentTarget.dataset.key]: e.detail.value }) },
  async submit() {
    if (this.data.busy) return
    const f = this.data.form
    if (!f.title || !f.title.trim() || !f.description || !f.description.trim() || !/^1\d{10}$/.test(f.phone || '')) return warn('请填写名称、说明及 11 位电话')
    this.setData({ busy: true })
    try {
      await api('/consignments', { title: f.title.trim(), phone: f.phone, description: f.description.trim() })
      wx.redirectTo({ url: '/pages/records/index?tab=consignments', success: () => warn('委托已提交') })
    } catch (error) { warn(error) }
    finally { this.setData({ busy: false }) }
  }
})
