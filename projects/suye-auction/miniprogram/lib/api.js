const { origin } = require('./config')
const roles = { buyer: '已交保买家', new: '首次参拍', vip: 'VIP 买家' }
const role = () => wx.getStorageSync('suye-role') || 'buyer'
let token = ''
let loginTask
let generation = 0
function send(path, data, bearer) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    wx.request({
      url: origin + '/api' + path,
      method: data === undefined ? 'GET' : 'POST',
      data,
      timeout: 10000,
      header: { 'content-type': 'application/json', ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}) },
      success(res) {
        const body = res.data || {}
        if (res.statusCode < 200 || res.statusCode > 299) {
          return reject(Object.assign(new Error(body.error || '服务暂不可用'), { status: res.statusCode, code: body.code }))
        }
        if (body.now) getApp().globalData.clockOffset = body.now - Math.round((started + Date.now()) / 2)
        resolve(body)
      },
      fail() { reject(new Error('未连接演示服务，请检查接口地址和端口')) }
    })
  })
}
function logout() {
  ++generation
  loginTask = null
  token = ''
}
function login(next) {
  if (!Object.prototype.hasOwnProperty.call(roles, next)) throw Error('未知身份')
  logout()
  const mark = generation
  const task = send('/demo/login', { role: next }).then(res => {
    if (generation !== mark) throw Error('已切换账户')
    wx.setStorageSync('suye-role', next)
    token = res.token
    loginTask = null
    return token
  }).catch(error => {
    if (generation === mark) loginTask = null
    throw error
  })
  loginTask = task
  return task
}
async function api(path, data) {
  const key = token || await (loginTask || login(role()))
  try {
    const result = await send(path, data, key)
    if (token !== key) throw Error('已切换账户')
    return result
  } catch (error) {
    if (error.status === 401 && key === token) {
      logout()
      // Never replay a write with financial consequences after session expiry.
      if (data === undefined) return send(path, undefined, await login(role()))
    }
    throw error
  }
}
function now() { return Date.now() + getApp().globalData.clockOffset }
function asset(src) { return !src || /^(?:https?:|wxfile:)/.test(src) ? src : origin + '/' + src.replace(/^\/+/, '') }
function warn(error) { wx.showToast({ title: error.message || String(error), icon: 'none', duration: 2400 }) }
function confirm(title, content, confirmText = '确定') {
  return new Promise(resolve => wx.showModal({ title, content, confirmText, confirmColor: '#143f35',
    success: res => resolve(res.confirm), fail: () => resolve(false) }))
}
module.exports = { api, login, logout, now, asset, warn, confirm, role, roles }
