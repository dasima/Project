const statusNames = { live: '竞拍中', sold: '已成交', unsold: '已流拍', withdrawn: '已撤拍', upcoming: '预展中' }
const money = value => String(Number(value || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
const two = n => String(n).padStart(2, '0')
function date(ms, seconds = false) {
  if (!ms) return '待定'
  const dt = new Date(Number(ms) + 8 * 3600000)
  return two(dt.getUTCMonth() + 1) + '月' + two(dt.getUTCDate()) + '日 ' +
    two(dt.getUTCHours()) + ':' + two(dt.getUTCMinutes()) + (seconds ? ':' + two(dt.getUTCSeconds()) : '')
}
function countdown(ms) {
  const sec = Math.max(0, Math.ceil(ms / 1000))
  return [Math.floor(sec / 3600), Math.floor(sec / 60) % 60, sec % 60].map(two).join(' : ')
}
function lotInfo(lot) {
  return { ...lot, displayPrice: money(lot.price), state: statusNames[lot.status],
    priceLabel: lot.status === 'sold' ? '成交价' : lot.bidCount ? '当前价' : '起拍价',
    endText: date(lot.endAt, true), ended: !['live', 'upcoming'].includes(lot.status) }
}
function readyStep(user, deposits, sid) {
  if (!user.verified || !user.phone || !user.address || !user.email) return 'profile'
  if (!user.signed) return 'sign'
  if (!user.vip && !deposits.some(d => d.sessionId === sid && d.status === 'frozen')) return 'deposit'
  return 'ready'
}
function stepAt(steps, price) {
  let unit = steps[0][1]
  for (const [start, step] of steps) {
    if (price < start) break
    unit = step
  }
  return unit
}
// Jump to each next threshold so manual input never causes an unbounded loop.
function validPrice(steps, floor, input) {
  const value = Number(input)
  if (!/^\d+$/.test(String(input)) || !Number.isSafeInteger(value) || value < floor || value < 0 || value > 1000000000) return false
  let p = floor
  for (let i = 0; i < steps.length && p < value; i++) {
    const boundary = i + 1 < steps.length ? steps[i + 1][0] : Infinity
    if (p >= boundary) continue
    const stride = steps[i][1]
    p += Math.ceil((Math.min(value, boundary) - p) / stride) * stride
  }
  return p === value
}
function changePrice(steps, floor, current, up) {
  if (!validPrice(steps, floor, current)) return floor
  let p = Number(current)
  if (up) return p + stepAt(steps, p)
  if (p === floor) return floor
  // A custom starting price can cross a threshold without landing on it.
  for (let i = steps.length - 1; i >= 0; i--) {
    const previous = p - steps[i][1]
    if (previous >= floor && stepAt(steps, previous) === steps[i][1] && validPrice(steps, floor, previous)) return previous
  }
  return floor
}
module.exports = { money, date, countdown, lotInfo, readyStep, validPrice, changePrice }
