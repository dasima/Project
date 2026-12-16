const { api, warn, confirm } = require('../../lib/api')
const { readyStep, money } = require('../../lib/business')
const free = { loading: true, agreed: false, read: false, hasInk: false, busy: false, form: {}, step: '' }
Page({
  data: free,
  onLoad(query) {
    this.setData({ edit: query.mode === 'edit', fromLot: !!query.lot })
    if (this.data.edit) wx.setNavigationBarTitle({ title: '我的资料' })
    return this.refresh()
  },
  async refresh() {
    try {
      const [me, catalog] = await Promise.all([api('/me'), api('/catalog')])
      const { user, deposits } = me
      const { session, agreement, version } = catalog
      const step = this.data.edit ? 'profile' : readyStep(user, deposits, session.id)
      this.setData({ loading: false, error: '', step, form: user, seller: me.consignments.length > 0,
        session, version, agreement, deposit: money(session.deposit), read: false, hasInk: false, agreed: false
      }, () => { if (step === 'sign') this.initSign() })
      if (step === 'ready' && this.data.fromLot) {
        wx.navigateBack({ success: () => warn('登记完成，请确认出价') })
      }
    } catch (error) { this.setData({ loading: false, error: error.message }) }
  },
  input(e) { this.setData({ ['form.' + e.currentTarget.dataset.key]: e.detail.value }) },
  fill() {
    const data = { phone: '13800000001', address: '示例市玉兰路 1 号', email: 'demo@example.invalid', realName: '示例用户' }
    if (this.data.form.verified) data.realName = this.data.form.realName
    this.setData({ form: { ...this.data.form, ...data } })
  },
  async save() {
    const data = {}
    const keys = ['nickname', 'realName', 'phone', 'email', 'address']
    if (this.data.seller) keys.push('payout')
    keys.forEach(k => { data[k] = (this.data.form[k] || '').trim() })
    if (!data.nickname || !data.realName || !data.address) return warn('请补全昵称、姓名和收货地址')
    if (!/^1\d{10}$/.test(data.phone) || !/^\S+@\S+\.\S+$/.test(data.email)) return warn('请检查手机号和邮箱格式')
    await this.run(async () => {
      await api('/profile', data)
      if (this.data.edit) wx.navigateBack({ success: () => warn('资料已更新') })
      else await this.refresh()
    })
  },
  initSign() {
    this.ctx = wx.createCanvasContext('signature', this)
    this.clear()
    const q = wx.createSelectorQuery().in(this)
    q.select('#agreement').boundingClientRect()
    q.select('#terms').boundingClientRect()
    q.exec(([box, text]) => {
      if (box && text && box.height >= text.height) this.read()
    })
  },
  read() { this.setData({ read: true }) },
  start(e) {
    if (!this.data.read || this.data.busy || !this.ctx) return
    this.point = e.touches[0]
  },
  move(e) {
    if (!this.point || this.data.busy) return
    const p = e.touches[0]
    const ctx = this.ctx
    ctx.setStrokeStyle('#143f35')
    ctx.setLineWidth(3)
    ctx.setLineCap('round')
    ctx.beginPath()
    ctx.moveTo(this.point.x, this.point.y)
    ctx.lineTo(p.x, p.y)
    ctx.stroke()
    ctx.draw(true)
    this.ink += Math.abs(p.x - this.point.x) + Math.abs(p.y - this.point.y)
    this.point = p
    if (this.ink > 24 && !this.data.hasInk) this.setData({ hasInk: true })
  },
  end() { this.point = null },
  clear() {
    this.end()
    this.ink = 0
    this.ctx.setFillStyle('#ffffff')
    this.ctx.fillRect(0, 0, 1200, 600)
    this.ctx.draw(false)
    this.setData({ hasInk: false })
  },
  async sign() {
    if (!this.data.read || !this.data.hasInk) return warn('请先读完协议并手写签名')
    await this.run(async () => {
      const path = await new Promise((resolve, reject) => wx.canvasToTempFilePath({
        canvasId: 'signature', fileType: 'png', destWidth: 600, destHeight: 240,
        success: res => resolve(res.tempFilePath), fail: () => reject(Error('无法读取签名，请重新书写'))
      }, this))
      const b64 = wx.getFileSystemManager().readFileSync(path, 'base64')
      try {
        await api('/sign', { signature: 'data:image/png;base64,' + b64, version: this.data.version })
      } catch (error) {
        if (error.status === 409) await this.refresh()
        throw error
      }
      await this.refresh()
    })
  },
  check(e) { this.setData({ agreed: e.detail.value.includes('yes') }) },
  async deposit() {
    if (!this.data.agreed) return warn('请阅读并勾选专场须知和免责声明')
    await this.run(async () => {
      if (!await confirm('模拟缴纳保证金', '本场保证金 ¥' + this.data.deposit + '，仅用于本地演示，不会真实扣款。', '模拟缴纳')) return
      await api('/deposit', { agreed: true })
      await this.refresh()
    })
  },
  async run(task) {
    if (this.data.busy) return
    this.setData({ busy: true })
    try { await task() }
    catch (error) { warn(error) }
    finally { this.setData({ busy: false }) }
  }
})
