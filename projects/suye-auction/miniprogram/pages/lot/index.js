const { api, asset, now, warn, confirm } = require('../../lib/api')
const { date, money, lotInfo, countdown, readyStep, validPrice, changePrice } = require('../../lib/business')
const { makePoster } = require('../../lib/poster')
Page({
  data: { loading: true, type: 'live', amount: '', index: 0, bids: [], all: false, busy: false },
  onLoad(query) { this.id = encodeURIComponent(query.id || ''); this.base = '/lots/' + this.id },
  onShow() {
    this.visible = true
    this.refresh()
    this.clock = setInterval(() => this.tick(), 300)
    this.poll = setInterval(() => {
      if (!this.data.busy && (!this.data.lot || !this.data.lot.ended)) this.refresh(true)
    }, 2300)
  },
  onHide() { this.visible = false; clearInterval(this.clock); clearInterval(this.poll) },
  onUnload() { this.onHide() },
  onPullDownRefresh() { this.refresh().finally(() => wx.stopPullDownRefresh()) },
  async refresh(silent = false) {
    if (this.pending && silent === true) return
    const attempt = (this.sequence || 0) + 1
    this.pending = this.sequence = attempt
    try {
      const [result, catalog] = await Promise.all([
        api(this.base + (this.seen ? '?poll=1' : '')),
        this.catalog && silent === true && Date.now() - this.lastCatalog < 15000 ? this.catalog : api('/catalog')
      ])
      if (this.sequence !== attempt) return
      this.seen = true
      if (this.catalog !== catalog) this.lastCatalog = Date.now()
      this.catalog = catalog
      const { lot, mine, bids } = result
      const info = lotInfo(lot)
      const changed = !this.data.lot || this.data.lot.nextPrice !== lot.nextPrice
      const data = { loading: false, error: '', offline: '', lot: info, mine,
        session: catalog.session, steps: catalog.steps, limitText: money(mine.limit) }
      if (changed && !this.dirty) data.amount = String(lot.nextPrice)
      if (!this.data.lot || this.data.lot.image !== lot.image) {
        data.images = (lot.images && lot.images.length ? lot.images : [lot.image]).map(asset)
        data.video = asset(lot.video)
      }
      if (this.data.bids.length !== bids.length || bids[0] && this.data.bids[0].id !== bids[0].id) {
        data.bids = bids.map(b => ({ ...b, time: date(b.at, true), displayPrice: money(b.price) }))
        data.records = this.data.all ? data.bids : data.bids.slice(0, 4)
      }
      this.setData(data)
      this.tick()
    } catch (error) {
      this.setData(this.data.lot ? { offline: error.message } : { loading: false, error: error.message })
    } finally { if (this.pending === attempt) this.pending = false }
  },
  tick() {
    const lot = this.data.lot
    if (!lot || lot.status !== 'live') return
    const left = lot.endAt - now()
    const display = countdown(left)
    if (display !== this.data.left || (left <= 0) !== this.data.stopped || (left <= 10000) !== this.data.urgent) this.setData({ left: display, stopped: left <= 0, urgent: left <= 10000 })
    if (left <= 0 && !this.finalizing && (!this.lastCheck || Date.now() - this.lastCheck >= 1500)) {
      this.lastCheck = Date.now()
      this.finalizing = true
      this.refresh(true).finally(() => { this.finalizing = false })
    }
  },
  slide(e) { this.setData({ index: e.detail.current }) },
  preview(e) { wx.previewImage({ current: e.currentTarget.dataset.src, urls: this.data.images }) },
  toggleBids() {
    const all = !this.data.all
    this.setData({ all, records: all ? this.data.bids : this.data.bids.slice(0, 4) })
  },
  async follow() {
    if (this.following) return
    this.following = true
    try {
      const following = !this.data.mine.following
      await api(this.base + '/follow', { following })
      this.setData({ 'mine.following': following })
      warn(following ? '已关注本件拍品' : '已取消关注')
      await this.refresh()
    } catch (error) { warn(error) }
    finally { this.following = false }
  },
  choose(e) {
    const type = e.currentTarget.dataset.type
    const { lot, mine, steps } = this.data
    let min = lot.nextPrice
    if (type === 'proxy' && mine.leading && mine.limit >= min) min = changePrice(steps, min, mine.limit, true)
    this.dirty = false
    this.setData({ type, amount: String(Math.min(min, 1000000000)) })
  },
  input(e) { this.dirty = true; this.setData({ amount: e.detail.value }) },
  adjust(e) {
    const time = Date.now()
    if (time - (this.lastAdjust || 0) < 220 || this.data.busy) return
    this.lastAdjust = time
    const { lot, amount, steps } = this.data
    this.dirty = true
    const next = changePrice(steps, lot.nextPrice, amount, e.currentTarget.dataset.dir === 'up')
    if (next > 1000000000) return warn('已达系统金额上限')
    this.setData({ amount: String(next) })
  },
  async bid() {
    const { lot, session, type, steps, mine, amount, stopped, offline, busy } = this.data
    if (busy || stopped || offline || lot.status !== 'live') return
    if (mine.leading && type === 'live') return warn('您已领先，可设置代理上限')
    if (!validPrice(steps, lot.nextPrice, amount)) return warn('请按阶梯出价，最低 ¥' + money(lot.nextPrice))
    if (type === 'proxy' && mine.leading && Number(amount) <= mine.limit) return warn('请输入高于当前上限的代理价')
    this.setData({ busy: true })
    try {
      const me = await api('/me')
      const step = readyStep(me.user, me.deposits, session.id)
      if (step !== 'ready') {
        const message = { profile: '请先完成演示实名与收货资料登记。', sign: '请先阅读并手签当前版本交易协议。', deposit: '本场需缴纳定额保证金 ¥' + money(session.deposit) + '。' }
        if (await confirm('办理参拍登记', message[step] + '完成后返回本页确认出价。', '去登记')) {
          wx.navigateTo({ url: '/pages/join/index?lot=' + this.id })
        }
        return
      }
      const proxy = type === 'proxy'
      const note = proxy ? '这是代理上限，系统将在此金额内逐阶应价。' :
        !lot.bidCount ? '无人竞争时仅按起拍价领先。' : '出价成功后不可撤回，请核对金额。'
      if (!await confirm(proxy ? '确认代理上限' : '确认实时出价', lot.title + '　¥' + money(amount) + '\n' + note, '确认出价')) return
      if (lot.endAt <= now()) return warn('倒计时已结束，请查看最新状态')
      const requestId = 'mp-' + Date.now() + '-' + Math.random().toString(36).slice(2)
      await api(this.base + '/bid', { type, amount: Number(amount), requestId })
      this.dirty = false
      await this.refresh()
      this.choose({ currentTarget: { dataset: { type } } })
      warn(this.data.offline ? '已提交，请刷新核对结果' : (this.data.mine.leading ? '已出价，您当前领先' : '已出价，已有其他买家领先'))
    } catch (error) { warn(error); await this.refresh() }
    finally { this.setData({ busy: false }) }
  },
  async cancel() {
    if (this.data.busy) return
    this.setData({ busy: true })
    try {
      await api(this.base + '/cancel', {})
      this.dirty = false
      await this.refresh()
      this.setData({ amount: String(this.data.lot.nextPrice) })
      warn('已取消未用代理额度')
    } catch (error) { warn(error); await this.refresh() }
    finally { this.setData({ busy: false }) }
  },
  async poster() {
    if (this.posterBusy) return
    this.posterBusy = true
    wx.showLoading({ title: '正在生成海报' })
    try {
      const path = await makePoster(this, this.data.lot, this.data.images[0], this.data.session.title)
      wx.previewImage({ current: path, urls: [path] })
    } catch (error) { warn('图片加载失败，请重试') }
    finally { this.posterBusy = false; wx.hideLoading() }
  },
  onShareAppMessage() {
    const lot = this.data.lot
    return { title: '素叶拍卖 · ' + lot.title, path: '/pages/lot/index?id=' + this.id, imageUrl: this.data.images[0] }
  }
})
