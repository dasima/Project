const KEY = 'zhenguang.watch.v1'
const LIMIT = 50

function list() {
  try {
    const records = wx.getStorageSync(KEY)
    if (Array.isArray(records)) {
      return records.filter(r => r && r.dramaId != null && r.episodeId != null &&
        Number.isInteger(r.index) && r.index >= 0 && Number.isFinite(r.seconds) &&
        r.seconds >= 0).slice(0, LIMIT)
    }
  } catch (err) {
    // 本地存储不可用时仍允许播放。
  }
  return []
}

function write(record) {
  try {
    const previous = list().filter(r => String(r.dramaId) !== String(record.dramaId))
    wx.setStorageSync(KEY, [record, ...previous].slice(0, LIMIT))
  } catch (err) {
    // 缓存已满时，播放不应被中断。
  }
}

function clear() {
  try {
    wx.removeStorageSync(KEY)
    return true
  } catch (err) { return false }
}

// 后台可以调整分集顺序。只根据稳定的分集 ID 找回进度。
function resume(drama) {
  const last = list().find(r => String(r.dramaId) === String(drama.id))
  if (last) {
    const index = drama.episodes.findIndex(ep => String(ep.id) === String(last.episodeId))
    if (index >= 0) {
      if (!last.finished) return { index, seconds: last.seconds }
      if (index + 1 < drama.episodes.length) return { index: index + 1, seconds: 0 }
    }
  }
  return { index: 0, seconds: 0 }
}

module.exports = { list, write, clear, resume }
