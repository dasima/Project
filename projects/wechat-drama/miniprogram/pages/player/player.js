const api = require('../../utils/api')
const history = require('../../utils/history')

Page({
  data: {
    loading: true, error: '', mediaError: false, ended: false, expanded: false,
    players: [], numbers: [], index: 0, label: '', poster: '', anchor: ''
  },

  onLoad(options) {
    this.dramaId = options.id
    this.token = 0
    this.visible = true
    return this.load()
  },

  async load() {
    if (this.fetching) return
    this.fetching = true
    this.setData({ loading: true, error: '' })
    try {
      if (!this.dramaId) throw new Error('缺少剧目编号，请从剧场进入')
      const drama = await api.detail(this.dramaId)
      if (this.closed) return
      this.drama = drama
      wx.setNavigationBarTitle({ title: drama.title })
      const { index, seconds } = history.resume(drama)
      this.setData({ loading: false, poster: drama.cover, numbers: drama.episodes.map((_, i) => i + 1) })
      this.open(index, seconds)
    } catch (err) {
      if (!this.closed) this.setData({ loading: false, error: err.message })
    } finally {
      this.fetching = false
    }
  },

  open(index, seconds = 0) {
    const ep = this.drama.episodes[index]
    if (!ep || this.closed) return
    // 每次选集都用新组件，忽略已移除视频迟到的暂停、计时和结束事件。
    const token = ++this.token
    this.playing = false
    this.playOnShow = !this.visible
    this.started = false
    this.lastWrite = 0
    this.seconds = seconds
    this.duration = 0
    const number = '第 ' + (index + 1) + ' 集'
    this.setData({
      index, ended: false, expanded: false, anchor: '', mediaError: !ep.url,
      label: !ep.title || ep.title === number ? number : number + ' · ' + ep.title,
      players: ep.url ? [{ token, url: ep.url, start: seconds, autoplay: this.visible }] : []
    })
  },

  active(event) {
    return !this.closed && this.data.players.length > 0 &&
      Number(event.currentTarget.dataset.token) === this.token
  },

  context() { return wx.createVideoContext('video' + this.token, this) },

  onPlay(event) {
    if (!this.active(event)) return
    if (!this.visible) {
      this.playOnShow = true
      this.context().pause()
      return
    }
    this.playing = true
    this.started = true
    this.save()
  },

  onTimeUpdate(event) {
    if (!this.active(event) || !this.started) return
    const { currentTime, duration } = event.detail
    if (Number.isFinite(currentTime) && currentTime >= 0) this.seconds = currentTime
    if (Number.isFinite(duration) && duration > 0) this.duration = duration
    if (Date.now() - this.lastWrite >= 3000) this.save()
  },

  onPause(event) {
    if (!this.active(event)) return
    this.playing = false
    this.save()
  },

  save(finished = false) {
    if (!this.started || !this.drama || this.data.ended) return
    const index = this.data.index
    history.write({
      dramaId: this.drama.id, episodeId: this.drama.episodes[index].id, index,
      seconds: Math.floor(this.seconds), duration: this.duration, finished
    })
    this.lastWrite = Date.now()
  },

  onEnded(event) {
    if (!this.active(event)) return
    this.save(true)
    if (this.data.index + 1 < this.drama.episodes.length) {
      this.open(this.data.index + 1)
    } else {
      this.playing = false
      this.setData({ ended: true, players: [], expanded: false })
    }
  },

  onVideoError(event) {
    if (!this.active(event)) return
    this.save()
    this.playing = false
    this.setData({ mediaError: true, players: [] })
  },

  retry() { this.open(this.data.index, Math.floor(this.seconds)) },
  replay() { this.open(0) },
  next() { this.open(this.data.index + 1) },

  toggleList() {
    const expanded = !this.data.expanded
    this.setData({ expanded, anchor: expanded ? 'episode' + this.data.index : '' })
  },

  choose(event) {
    const index = Number(event.currentTarget.dataset.index)
    if (index === this.data.index && this.data.players.length) {
      this.setData({ expanded: false, anchor: '' })
    } else {
      this.open(index)
    }
  },

  onHide() {
    this.visible = false
    this.save()
    if (this.playing && this.data.players.length) {
      this.playOnShow = true
      this.context().pause()
    }
  },

  onShow() {
    this.visible = true
    if (this.playOnShow && this.data.players.length) this.context().play()
    this.playOnShow = false
  },

  onUnload() {
    this.closed = true
    this.save()
  },

  home() {
    if (getCurrentPages().length > 1) wx.navigateBack()
    else wx.reLaunch({ url: '/pages/home/home' })
  }
})
