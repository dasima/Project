const $ = selector => document.querySelector(selector)
const player = $('#player')
const query = $('#query')
const storageKey = 'zhenguang.web.v1'
let catalog = []
let category = ''
let recentOnly = false
let featured = 0
let activeRequest
let media
let saveProgress = () => {}
let refreshId = 0

function readRecords() {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey))
    if (Array.isArray(data)) return data.filter(r => r && Number.isInteger(r.id) &&
      Number.isInteger(r.episodeId) && Number.isFinite(r.seconds) && r.seconds >= 0).slice(0, 50)
  } catch {}
  return []
}

let records = readRecords()
function persist(items) {
  records = items
  try { localStorage.setItem(storageKey, JSON.stringify(records)) } catch {}
}

async function request(path, signal) {
  const res = await fetch('/api/dramas' + path, { signal })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || '请求失败，请稍后重试')
  return data
}

function message(parent, text = '', action, callback) {
  const box = $(parent)
  box.hidden = !text
  box.querySelector('p').textContent = text
  const button = box.querySelector('button')
  button.hidden = !action
  button.textContent = action || ''
  button.onclick = callback || null
}

function control(text, selected, onClick, label) {
  const button = document.createElement('button')
  button.textContent = text
  button.setAttribute('aria-pressed', selected)
  if (label) button.setAttribute('aria-label', label)
  button.onclick = onClick
  return button
}

function renderHero(index) {
  const top = catalog.slice(0, 5)
  if (!top.length) return
  featured = (index + top.length) % top.length
  const item = top[featured]
  const img = $('#backdrop')
  const source = item.cover.replace(/^\/demo\/(station|beacon|maple|rooftop|snow|orbit)\.jpg$/, '/demo/$1-wide.jpg')
  img.onerror = () => {
    if (img.getAttribute('src') !== item.cover) img.src = item.cover
    else img.hidden = true
  }
  img.hidden = false
  img.src = source
  $('h1').textContent = item.title
  $('.meta').textContent = item.category + '   ·   共 ' + item.episodeCount + ' 集'
  $('.intro p').textContent = item.description
  const record = records.find(r => r.id === item.id)
  $('#start span').textContent = !record ? '立即播放' :
    (record.ended && record.index + 1 >= item.episodeCount ? '重新播放' : '继续播放')
  $('#start').onclick = () => play(item)
  $('.slider').hidden = top.length === 1
  $('#dots').replaceChildren(...top.map((entry, i) => control('', i === featured, () => renderHero(i), entry.title)))
}

function card(item) {
  const el = $('#card').content.firstElementChild.cloneNode(true)
  const image = el.querySelector('img')
  image.onerror = () => { image.hidden = true }
  image.src = item.cover
  el.querySelector('strong').textContent = item.title
  el.querySelector('.count').textContent = '共 ' + item.episodeCount + ' 集'
  let detail = item.category
  if (recentOnly) {
    const r = records.find(entry => entry.id === item.id)
    detail = r.ended && r.index + 1 >= item.episodeCount ? '已看完' :
      '继续第 ' + Math.min(r.index + (r.ended ? 2 : 1), item.episodeCount) + ' 集'
    el.querySelector('.progress').style.width = (r.ended ? 100 : Math.min(100, 100 * r.seconds / r.duration || 0)) + '%'
  }
  el.querySelector('small').textContent = detail
  el.onclick = () => play(item)
  return el
}

function render() {
  const keyword = query.value.trim().toLowerCase()
  const home = !recentOnly && !keyword
  $('#hero').hidden = !home || !catalog.length
  $('.toolbar').hidden = !catalog.length && home
  $('#history').setAttribute('aria-pressed', recentOnly)
  $('#back').hidden = home
  $('#clear').hidden = !recentOnly || !records.length
  $('.toolbar h2').textContent = recentOnly ? '观看记录' : keyword ? '搜索结果' : '全部短剧'
  $('#categories').hidden = !home
  if (home && catalog.length) {
    renderHero(featured)
    const choices = ['', ...new Set(catalog.map(d => d.category))]
    $('#categories').replaceChildren(...choices.map(c => control(c || '全部', c === category, event => {
      category = c
      for (const button of $('#categories').children) button.setAttribute('aria-pressed', button === event.currentTarget)
      renderGrid()
    })))
  }
  renderGrid()

  function renderGrid() {
    const items = recentOnly ? records.map(r => catalog.find(d => d.id === r.id)).filter(Boolean) :
      catalog.filter(d => keyword ? [d.title, d.category, d.description].join(' ').toLowerCase().includes(keyword)
        : !category || d.category === category)
    $('#grid').replaceChildren(...items.map(card))
    if (items.length) message('.message')
    else if (recentOnly) message('.message', '还没有观看记录', '去看短剧', homePage)
    else if (keyword) message('.message', '没有找到相关短剧', '查看全部', homePage)
    else message('.message', '暂无已上架的短剧', '刷新', () => load())
  }
}

function homePage() {
  category = ''
  query.value = ''
  recentOnly = false
  render()
}

async function load(silent = false) {
  const id = ++refreshId
  try {
    const { items } = await request('')
    if (id !== refreshId) return
    catalog = items
    if (!catalog.some(d => d.category === category)) category = ''
    render()
  } catch {
    if (!silent || !catalog.length) message('.message', '无法加载剧目，请检查网络', '重新加载', () => load())
  }
}

function releaseVideo() {
  saveProgress()
  saveProgress = () => {}
  if (!media) return
  const old = media
  media = null
  old.pause()
  old.removeAttribute('src')
  old.load()
  old.remove()
}

async function play(summary) {
  activeRequest?.abort()
  const controller = new AbortController()
  activeRequest = controller
  releaseVideo()
  $('#drama-title').textContent = summary.title
  $('#episode-title').textContent = ''
  $('#total').textContent = ''
  $('#synopsis').textContent = summary.description
  $('#episodes').replaceChildren()
  $('#skip').hidden = true
  message('.notice', '正在加载剧集…')
  if (!player.open) player.showModal()
  try {
    const { item } = await request('/' + summary.id, controller.signal)
    if (controller.signal.aborted || !player.open) return
    if (!item.episodes.length) throw new Error('本剧暂时没有可播放的剧集')
    $('#drama-title').textContent = item.title
    $('#synopsis').textContent = item.description
    $('#total').textContent = '共 ' + item.episodes.length + ' 集'
    const r = records.find(r => r.id === item.id)
    const at = item.episodes.findIndex(ep => ep.id === r?.episodeId)
    const resume = at !== -1 && !r.ended
    const index = at === -1 ? 0 : resume ? at : (at + 1) % item.episodes.length
    $('#episodes').replaceChildren(...item.episodes.map((ep, i) => {
      const button = control(i + 1, false, () => startEpisode(item, i), '第 ' + (i + 1) + ' 集 ' + ep.title)
      button.title = ep.title
      return button
    }))
    startEpisode(item, index, resume ? r.seconds : 0)
  } catch (err) {
    if (!controller.signal.aborted) message('.notice', err instanceof TypeError ? '无法加载剧集，请检查网络' : err.message, '重试', () => play(summary))
  }
}

function startEpisode(item, index, seconds = 0) {
  releaseVideo()
  const episode = item.episodes[index]
  const last = index === item.episodes.length - 1
  const label = '第 ' + (index + 1) + ' 集'
  $('#episode-title').textContent = !episode.title || label === episode.title ? label : label + ' · ' + episode.title
  $('#skip').hidden = last
  $('#skip').onclick = () => { if (!last) startEpisode(item, index + 1) }
  Array.from($('#episodes').children).forEach((button, i) => button.setAttribute('aria-pressed', i === index))
  const panel = $('aside')
  const selected = $('#episodes').children[index]
  if (selected.offsetTop + selected.offsetHeight > panel.scrollTop + panel.clientHeight ||
      selected.getBoundingClientRect().top < panel.getBoundingClientRect().top) {
    selected.scrollIntoView({ block:'nearest' })
  }
  message('.notice')
  const video = document.createElement('video')
  media = video
  video.controls = true
  video.playsInline = true
  video.poster = item.cover
  video.onloadedmetadata = () => {
    if (media === video && seconds > 0 && seconds < video.duration) video.currentTime = seconds
  }
  let started = false
  let written = 0
  saveProgress = () => {
    if (media !== video || !started) return
    const record = { id:item.id, episodeId:episode.id, index, seconds:video.currentTime, duration:video.duration, ended:video.ended }
    persist([record, ...records.filter(r => r.id !== item.id)].slice(0, 50))
    written = Date.now()
  }
  video.onplaying = () => {
    if (media !== video) return
    started = true
    saveProgress()
  }
  video.ontimeupdate = () => { if (media === video && Date.now() - written > 2500) saveProgress() }
  video.onpause = video.onseeked = () => { if (media === video) saveProgress() }
  video.onended = () => {
    if (media !== video) return
    if (!last) startEpisode(item, index + 1)
    else {
      releaseVideo()
      message('.notice', '全剧已看完', '从头再看', () => startEpisode(item, 0))
    }
  }
  video.onerror = () => {
    if (media !== video) return
    const retryFrom = started ? video.currentTime : seconds
    releaseVideo()
    message('.notice', '这集暂时无法播放，请检查片源或网络', '重新播放本集', () => startEpisode(item, index, retryFrom))
  }
  $('#stage').append(video)
  video.src = episode.url
  // 某些浏览器限制有声自动播放，保留原生播放按钮。
  video.play().catch(() => {})
}

player.addEventListener('close', () => {
  activeRequest?.abort()
  releaseVideo()
  render()
  load(true)
})
$('.exit').onclick = () => player.close()
$('#history').onclick = () => {
  recentOnly = !recentOnly
  query.value = ''
  render()
}
$('#clear').onclick = () => {
  if (confirm('清空本机浏览器中的观看记录和播放进度？')) {
    persist([])
    render()
  }
}
$('#back').onclick = homePage
query.oninput = () => { recentOnly = false; category = ''; render() }
$('#previous').onclick = () => renderHero(featured - 1)
$('#following').onclick = () => renderHero(featured + 1)
let swipe
$('#hero').addEventListener('touchstart', event => { swipe = event.touches[0] }, { passive:true })
$('#hero').addEventListener('touchend', event => {
  const end = event.changedTouches[0]
  if (!swipe) return
  const dx = end.clientX - swipe.clientX
  if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(end.clientY - swipe.clientY)) renderHero(featured + (dx < 0 ? 1 : -1))
  swipe = null
})
window.addEventListener('pagehide', () => saveProgress())
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { saveProgress(); media?.pause() }
  else if (!player.open) { records = readRecords(); load(true) }
})
load()
