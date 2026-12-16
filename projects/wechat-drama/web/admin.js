'use strict'

const $ = (selector, root = document) => root.querySelector(selector)
const clone = id => $(id).content.firstElementChild.cloneNode(true)
const form = $('#drama-form')
const episodes = $('#episodes')
const player = $('#player')
const video = $('video', player)
const uploading = $('#uploading')
const filters = [...document.querySelectorAll('#filters button')]
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
})

let dramas = []
let filter = 'all'
let editing = null
let dirty = false
let returnToEditor = false
let noticeTimer

function show(view) {
  for (const panel of ['startup', 'login', 'library', 'editor']) {
    $('#' + panel).hidden = panel !== view
  }
  $('#logout').hidden = view !== 'library' && view !== 'editor'
  window.scrollTo(0, 0)
}

function notify(message) {
  clearTimeout(noticeTimer)
  $('#notice').textContent = message
  $('#notice').hidden = false
  noticeTimer = setTimeout(() => { $('#notice').hidden = true }, 3500)
}

function confirmAction(title, text, action, destructive = false) {
  const dialog = $('#confirm')
  $('#confirm-title').textContent = title
  $('#question').textContent = text
  $('#accept').textContent = action
  $('#accept').className = destructive ? 'destructive' : 'primary'
  dialog.returnValue = 'cancel'
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), { once: true })
    dialog.showModal()
  })
}

function requireLogin(message = '') {
  // 重新登录后可继续编辑，管理密码与未保存的片源不写入浏览器存储。
  returnToEditor = !$('#editor').hidden
  $('#password').value = ''
  setPasswordVisible(false)
  $('#login-error').textContent = message
  $('#local-help').hidden = !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
  show('login')
  $('#password').focus()
}

async function api(path, method = 'GET', body) {
  let response
  try {
    response = await fetch('/api/admin' + path, {
      method,
      cache: 'no-store',
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  } catch {
    throw new Error('无法连接后台，请检查网络或服务是否已启动')
  }
  const data = await response.json().catch(() => null)
  if (response.status === 401 && path !== '/login') requireLogin('登录已过期，请重新登录')
  if (!response.ok) throw new Error(data?.error || '请求失败，状态码 ' + response.status)
  if (!data && response.status !== 204) throw new Error('后台返回的数据格式有误')
  return data
}

function setPasswordVisible(visible) {
  $('#password').type = visible ? 'text' : 'password'
  const button = $('#show-password')
  button.title = visible ? '隐藏密码' : '显示密码'
  button.setAttribute('aria-label', button.title)
  button.setAttribute('aria-pressed', String(visible))
}

$('#show-password').onclick = () => setPasswordVisible($('#password').type === 'password')
$('#login-form').onsubmit = async event => {
  event.preventDefault()
  $('#submit-login').disabled = true
  $('#login-error').textContent = ''
  try {
    await api('/login', 'POST', { password: $('#password').value })
    $('#password').value = ''
    if (returnToEditor) {
      show('editor')
      updatePoster()
      $('#edit-error').textContent = '已重新登录，请检查并再次保存。'
    } else {
      await loadLibrary()
    }
  } catch (error) {
    $('#login-error').textContent = error.message
  } finally {
    $('#submit-login').disabled = false
  }
}

async function mayLeave() {
  return !dirty || confirmAction('放弃修改？', '尚未保存的短剧信息和分集调整将丢失。', '放弃修改', true)
}

$('#logout').onclick = async () => {
  if (!await mayLeave()) return
  try {
    await api('/logout', 'POST', {})
    dirty = false
    location.replace('/admin')
  } catch (error) {
    notify(error.message)
  }
}

window.addEventListener('beforeunload', event => {
  if (dirty || uploading.open) {
    event.preventDefault()
    event.returnValue = true
  }
})

function setStatus(text = '', retry = false) {
  $('#status').hidden = !text
  $('#status p').textContent = text
  $('#reload').hidden = !retry
}

function setBadge(element, published) {
  element.classList.toggle('live', published)
  element.textContent = published ? '已上架' : '未上架'
}

function record(item) {
  const row = clone('#record-template')
  const img = $('img', row)
  if (item.cover) {
    img.onerror = () => { img.hidden = true }
    img.src = item.cover
    img.hidden = false
  }
  $('h3', row).textContent = $('h3', row).title = item.title
  $('small', row).textContent = item.category
  $('.total', row).textContent = item.episodeCount + ' 集'
  $('.rank', row).textContent = item.sortOrder
  setBadge($('.badge', row), item.published)
  $('time', row).dateTime = item.updatedAt
  $('time', row).textContent = dateFormat.format(new Date(item.updatedAt))
  $('.toggle', row).textContent = item.published ? '下架' : '上架'
  $('.edit', row).onclick = () => perform(() => editItem(item.id))
  $('.toggle', row).onclick = () => perform(() => toggleItem(item))
  $('.remove', row).onclick = () => perform(() => deleteItem(item))
  return row
}

function renderLibrary() {
  const term = $('#search').value.trim().toLowerCase()
  const matches = dramas.filter(item =>
    item.title.toLowerCase().includes(term) || item.category.toLowerCase().includes(term))
  const groups = {
    all: matches,
    live: matches.filter(item => item.published),
    draft: matches.filter(item => !item.published)
  }
  for (const button of filters) {
    const key = button.dataset.filter
    button.setAttribute('aria-pressed', String(key === filter))
    $('span', button).textContent = groups[key].length
  }
  $('#records').replaceChildren(...groups[filter].map(record))
  if (!dramas.length) setStatus('片库还是空的，点击“新建短剧”开始添加。')
  else setStatus(groups[filter].length ? '' : '没有匹配的短剧，请调整筛选条件。')
}

async function loadLibrary() {
  show('library')
  $('#records').replaceChildren()
  setStatus('正在加载短剧…')
  $('.toolbar').inert = true
  try {
    dramas = (await api('/dramas')).items
    renderLibrary()
    $('.toolbar').inert = false
  } catch (error) {
    setStatus(error.message, true)
  }
}

async function perform(task) {
  $('#library').inert = true
  $('#logout').disabled = true
  try {
    await task()
  } catch (error) {
    notify(error.message)
  } finally {
    $('#library').inert = false
    $('#logout').disabled = false
  }
}

async function editItem(id) {
  beginEdit((await api('/dramas/' + id)).item)
}

async function toggleItem(item) {
  const action = item.published ? '下架' : '上架'
  const detail = item.published ? '观众将无法继续从片库访问这部短剧。' : '所有观众都可以观看已添加的分集。'
  if (!await confirmAction(action + '《' + item.title + '》？', detail, '确认' + action, item.published)) return
  const path = '/dramas/' + item.id
  const current = (await api(path)).item
  if (current.updatedAt !== item.updatedAt) {
    await loadLibrary()
    return notify('短剧内容已变更，请核对后重试')
  }
  if (!item.published && (!current.cover || !current.episodes.length)) {
    beginEdit(current)
    $('#edit-error').textContent = '上架前请补充封面和至少一集视频。'
    return
  }
  await api(path, 'PUT', { ...current, published: !current.published })
  notify('已' + action)
  await loadLibrary()
}

async function deleteItem(item) {
  const message = '将从片库中删除这部短剧及其全部 ' + item.episodeCount + ' 集记录。此操作无法撤销。'
  if (!await confirmAction('删除《' + item.title + '》？', message, '确认删除', true)) return
  await api('/dramas/' + item.id, 'DELETE')
  notify('短剧已删除')
  await loadLibrary()
}

for (const button of filters) {
  button.onclick = () => { filter = button.dataset.filter; renderLibrary() }
}
$('#search').oninput = renderLibrary
$('#reload').onclick = loadLibrary
$('#create').onclick = () => beginEdit()
$('#back').onclick = async () => {
  if (!await mayLeave()) return
  dirty = false
  await loadLibrary()
}

// 只预览本站媒体目录和 HTTPS 地址，不允许任意协议或路径。
function validMedia(url) {
  if (/^\/(demo|uploads)\/([a-z0-9_-][a-z0-9_.-]*\/)*[a-z0-9_-][a-z0-9_.-]*$/i.test(url)) return true
  if (!/^https:\/\//i.test(url) || /[\s\\]/.test(url)) return false
  try {
    const parsed = new URL(url)
    return !parsed.username && !parsed.password
  } catch {
    return false
  }
}

function updatePoster() {
  const url = $('#cover').value.trim()
  const img = $('#poster')
  img.hidden = true
  $('#poster-label').textContent = url ? '封面加载失败' : '竖版封面'
  if (validMedia(url)) {
    $('#poster-label').textContent = '正在加载…'
    img.onload = () => { img.hidden = false }
    img.onerror = () => { $('#poster-label').textContent = '封面加载失败' }
    img.src = url
  } else {
    img.removeAttribute('src')
  }
}

$('#cover').onchange = updatePoster
function changed() {
  dirty = true
  $('#edit-error').textContent = ''
}
form.oninput = changed

function beginEdit(item = {}) {
  editing = item
  dirty = false
  form.reset()
  $('#edit-title').textContent = item.id ? '编辑短剧' : '新建短剧'
  $('#edit-error').textContent = ''
  setBadge($('#edit-status'), item.published)
  $('#draft').textContent = item.published ? '下架并保存' : '保存草稿'
  $('#publish').textContent = item.published ? '保存更改' : '保存并上架'
  $('#name').value = item.title || ''
  $('#category').value = item.category || ''
  $('#categories').replaceChildren(...[...new Set(dramas.map(d => d.category))].map(category => new Option(category)))
  $('#order').value = item.sortOrder || 0
  $('#description').value = item.description || ''
  $('#cover').value = item.cover || ''
  updatePoster()
  episodes.replaceChildren(...(item.episodes || []).map(episodeRow))
  numberEpisodes()
  show('editor')
}

function numberEpisodes() {
  const count = episodes.childElementCount
  $('#episode-count').textContent = count + ' 集'
  $('#no-episodes').hidden = count !== 0
  $('#batch').disabled = $('#add-episode').disabled = count >= 500
  Array.from(episodes.children).forEach((row, index) => {
    const label = '第 ' + (index + 1) + ' 集'
    $('.number', row).textContent = label
    $('.episode-name', row).setAttribute('aria-label', label + '名称')
    $('.episode-url', row).setAttribute('aria-label', label + '视频地址')
    $('.up', row).disabled = index === 0
    $('.down', row).disabled = index === count - 1
  })
}

function episodeRow(ep = {}) {
  const row = clone('#episode-template')
  if (ep.id) row.dataset.id = ep.id
  const name = $('.episode-name', row)
  const url = $('.episode-url', row)
  name.value = ep.title || ''
  url.value = ep.url || ''
  $('.up', row).onclick = () => moveEpisode(row, -1)
  $('.down', row).onclick = () => moveEpisode(row, 1)
  $('.remove', row).onclick = async () => {
    if ((name.value || url.value) && !await confirmAction('移除' + $('.number', row).textContent + '？',
      '保存短剧后，这一集将从播放列表移除。', '移除', true)) return
    row.remove()
    numberEpisodes()
    changed()
  }
  $('.upload', row).onclick = () => selectVideos(row)
  $('.preview', row).onclick = () => {
    if (!validMedia(url.value.trim())) {
      notify('请先上传视频或填写有效的 HTTPS 地址')
      return url.focus()
    }
    $('#preview-title').textContent = [$('.number', row).textContent, name.value].filter(Boolean).join(' · ')
    $('.error', player).textContent = ''
    video.src = url.value.trim()
    player.showModal()
    video.play().catch(() => {}) // 禁止自动播放时仍可使用原生控件。
  }
  return row
}

function moveEpisode(row, direction) {
  const adjacent = direction === -1 ? row.previousElementSibling : row.nextElementSibling
  if (!adjacent) return
  if (direction === -1) adjacent.before(row)
  else adjacent.after(row)
  numberEpisodes()
  changed()
  row.scrollIntoView({ block: 'center' })
}

$('#add-episode').onclick = () => {
  const row = episodeRow()
  episodes.append(row)
  numberEpisodes()
  changed()
  $('.episode-name', row).focus()
  row.scrollIntoView({ block: 'center' })
}

$('#close-player').onclick = () => player.close()
video.onerror = () => {
  if (player.open) $('.error', player).textContent = '无法播放，请检查视频地址、访问权限和编码格式。'
}
player.onclose = () => {
  video.pause()
  video.removeAttribute('src')
  video.load()
}

function readForm(published) {
  return {
    title: $('#name').value.trim(), category: $('#category').value.trim(),
    sortOrder: $('#order').valueAsNumber, description: $('#description').value.trim(),
    cover: $('#cover').value.trim(), published,
    episodes: Array.from(episodes.children, row => ({
      id: row.dataset.id ? Number(row.dataset.id) : undefined,
      title: $('.episode-name', row).value.trim(),
      url: $('.episode-url', row).value.trim()
    }))
  }
}

form.onsubmit = async event => {
  event.preventDefault()
  const payload = readForm(event.submitter?.value === 'live')
  if (editing.published && !payload.published &&
    !await confirmAction('下架并保存？', '修改将被保存，短剧将从观众片库中移除。', '下架并保存', true)) return
  $('#edit-error').textContent = ''
  $('#editor').inert = true
  $('#logout').disabled = true
  try {
    if (editing.id) await api('/dramas/' + editing.id, 'PUT', payload)
    else await api('/dramas', 'POST', payload)
    dirty = false
    filter = 'all'
    $('#search').value = ''
    notify(payload.published ? '已保存，观众现在可以观看' : '已保存至未上架列表')
    await loadLibrary()
  } catch (error) {
    $('#edit-error').textContent = error.message
  } finally {
    $('#editor').inert = false
    $('#logout').disabled = false
  }
}

// 每次只发送一个文件，避免把整批视频读进内存。已成功的分集立即写入编辑表单。
function uploadFile(file, kind) {
  const mimeTypes = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp4: 'video/mp4' }
  const ext = file.name.split('.').pop().toLowerCase()
  const mime = mimeTypes[ext]
  if (!Object.hasOwn(mimeTypes, ext) || (kind === 'video') !== (ext === 'mp4')) {
    throw new Error(kind === 'video' ? '视频仅支持 MP4' : '封面仅支持 JPG、PNG 或 WebP')
  }
  const limit = kind === 'video' ? 500 : 8
  if (!file.size || file.size > limit * 1024 * 1024) throw new Error('文件为空或超过 ' + limit + ' MB')
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/admin/upload?kind=' + kind)
    xhr.setRequestHeader('Content-Type', mime)
    xhr.responseType = 'json'
    xhr.upload.onprogress = event => {
      const percent = Math.min(100, Math.floor(event.loaded * 100 / file.size))
      $('#progress').value = percent
      $('#percent').textContent = percent === 100 ? '正在保存…' : percent + '%'
    }
    xhr.onload = () => {
      if (xhr.status === 401) requireLogin('登录已过期，请重新登录后再上传')
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response?.url) resolve(xhr.response.url)
      else reject(new Error(xhr.response?.error || '上传失败，状态码 ' + xhr.status))
    }
    xhr.onerror = () => reject(new Error('网络中断，请重试'))
    xhr.onabort = () => reject(new Error('已取消上传'))
    $('#abort').onclick = () => xhr.abort()
    xhr.send(file)
  })
}

uploading.oncancel = event => {
  event.preventDefault()
  $('#abort').click()
}

async function uploadFiles(files, kind, row = null) {
  if (!files.length) return
  if (kind === 'video' && !row && episodes.childElementCount + files.length > 500) {
    $('#edit-error').textContent = '每部短剧最多 500 集，请减少本次选择的文件数量。'
    return
  }
  uploading.showModal()
  let completed = 0
  try {
    for (const file of files) {
      $('#upload-label').textContent = '正在上传 ' + (completed + 1) + ' / ' + files.length
      $('#filename').textContent = file.name
      $('#progress').value = 0
      $('#percent').textContent = '0%'
      const url = await uploadFile(file, kind)
      if (kind === 'cover') {
        $('#cover').value = url
        updatePoster()
      } else if (row) {
        $('.episode-url', row).value = url
      } else {
        const title = file.name.replace(/\.mp4$/i, '').slice(0, 80)
        episodes.append(episodeRow({ title, url }))
      }
      completed++
      changed()
    }
    notify('上传完成，保存短剧后生效')
  } catch (error) {
    const prefix = completed ? '已保留前 ' + completed + ' 集。' : ''
    $('#edit-error').textContent = prefix + $('#filename').textContent + ' · ' + error.message
  } finally {
    if (kind === 'video' && !row) numberEpisodes()
    $('#abort').onclick = null
    uploading.close()
  }
}

function selectVideos(row) {
  const input = $('#video-file')
  input.multiple = !row
  input.value = ''
  input.onchange = () => {
    const files = Array.from(input.files).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
    uploadFiles(files, 'video', row)
  }
  input.click()
}

$('#batch').onclick = () => selectVideos(null)
$('#upload-cover').onclick = () => {
  $('#cover-file').value = ''
  $('#cover-file').click()
}
$('#cover-file').onchange = event => uploadFiles([...event.target.files], 'cover')

api('/session').then(session => session.authenticated ? loadLibrary() : requireLogin())
  .catch(error => requireLogin(error.message))
