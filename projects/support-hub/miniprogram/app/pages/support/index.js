// Only a project maintainer may change this URL. Never read a URL from launch parameters.
const SUPPORT_URL = 'https://support.example.com/?src=wechat'
const WAIT_MS = 18000

Page({
  data: { url: SUPPORT_URL, failed: false },
  onLoad() {
    this.watchLoad()
  },
  watchLoad() {
    clearTimeout(this.pending)
    this.pending = setTimeout(() => this.onWebError(), WAIT_MS)
  },
  onWebLoad() {
    clearTimeout(this.pending)
  },
  onWebError() {
    clearTimeout(this.pending)
    this.setData({ failed: true })
  },
  onUnload() {
    clearTimeout(this.pending)
  },
  retry() {
    if (!this.data.failed) return
    this.watchLoad()
    this.setData({ failed: false })
  },
  back() {
    const fail = () => wx.showToast({ title: '请点击右上角关闭', icon: 'none' })
    if (getCurrentPages().length > 1) wx.navigateBack({ delta: 1, fail })
    else if (typeof wx.exitMiniProgram === 'function') wx.exitMiniProgram({ fail })
    else fail()
  },
  onShareAppMessage() {
    return {
      title: '云答智能客服',
      path: '/pages/support/index',
      imageUrl: '/share.png'
    }
  }
})
