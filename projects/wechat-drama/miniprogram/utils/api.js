const base = require('../config').apiBase.replace(/\/+$/, '')

function mediaUrl(path) {
  if (typeof path !== 'string') return ''
  if (/^https:\/\//i.test(path)) return path
  return /^\/(demo|uploads)\//.test(path) ? base + path : ''
}

function request(path) {
  return new Promise((resolve, reject) => {
    wx.request({
      url: base + path,
      timeout: 12000,
      success({ statusCode, data }) {
        if (statusCode === 200 && data && typeof data === 'object') {
          resolve(data)
        } else {
          reject(new Error((data && data.error) || '服务暂时不可用，请稍后重试'))
        }
      },
      fail() { reject(new Error('无法连接剧场，请检查网络或稍后重试')) }
    })
  })
}

function catalog() {
  return request('/api/dramas').then(({ items }) => {
    if (!Array.isArray(items)) throw new Error('剧目列表加载失败')
    return items.map(item => ({ ...item, cover: mediaUrl(item.cover) }))
  })
}

function detail(id) {
  return request('/api/dramas/' + encodeURIComponent(id)).then(({ item }) => {
    if (!item || !Array.isArray(item.episodes) || !item.episodes.length) {
      throw new Error('本剧暂无可播放的剧集')
    }
    return {
      ...item,
      cover: mediaUrl(item.cover),
      episodes: item.episodes.map(ep => ({ ...ep, url: mediaUrl(ep.url) }))
    }
  })
}

module.exports = { catalog, detail }
