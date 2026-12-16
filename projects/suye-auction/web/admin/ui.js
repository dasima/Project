
const glyphs = {
  overview:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  lots:'M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5',
  session:'M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM7 2v5m10-5v5M3 10h18M7 15h5',
  rules:'M4 5h16M4 12h16M4 19h16M8 3v4m8 3v4m-6 3v4',
  users:'M15 21v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M8.5 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8m8 1a4 4 0 0 1 0 7m5 10v-2a5 5 0 0 0-4-5',
  consignments:'M4 8V4h16v4M3 8h18v13H3zM8 8v5h8V8M9 17h6',
  deposits:'M12 2l9 4v5c0 5-5 9-9 11-4-2-9-6-9-11V6zM8 11l3 3 5-5',
  orders:'M5 3h14v18l-4-2-3 2-3-2-4 2zM9 8h6m-6 5h4',
  ledger:'M4 20V5a2 2 0 0 1 2-2h14v15H6a2 2 0 0 0 0 4h14M9 8h6m-6 4h4',
  notifications:'M4 17h16l-2-4V9a6 6 0 0 0-12 0v4zM10 20q2 3 4 0M12 2v1',
  proxies:'M5 11h14v10H5zM8 11V7a4 4 0 1 1 8 0v4m-4 4v2',
  audit:'M12 3a9 9 0 1 1-8 5M3 4v5h5m4-2v6l4 2',
  arrow:'M9 5l7 7-7 7',open:'M13 4h7v7m0-7L9 15M8 5H4v15h15v-4',
  close:'M5 5l14 14M19 5 5 19',menu:'M3 6h18M3 12h18M3 18h18',
  add:'M12 4v16M4 12h16',refresh:'M20 9A8.5 8.5 0 0 0 5 6L3 9m0-6v6h6m-5 6a8.5 8.5 0 0 0 15 3l2-3m0 6v-6h-6',
  download:'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  search:'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm5 12 6 6',
  chart:'M4 3v17h17M8 15l4-5 3 2 6-7',
  hammer:'M4 8l6-6 8 8-6 6zM3 9l8-8m0 16 8-8m-4 4 7 7M3 21h10'
}
export const icon = name => `<svg aria-hidden="true" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${glyphs[name]}"/></svg>`
export const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
export const num = n => Number(n || 0).toLocaleString('zh-CN')
export const price = value => '¥' + num(value)
export const stamp = (at,full=false) => {
  if (!Number.isFinite(Number(at)) || !at) return '—'
  const iso = new Date(Number(at) + 8 * 3600_000).toISOString()
  return iso.slice(full ? 0 : 5, 19).replace('T',' ')
}
export const action = (key, label, id='', style='link', glyph='') =>
  `<button type="button" class="${style}" data-action="${key}" data-id="${escape(id)}">${glyph?icon(glyph):''}${escape(label)}</button>`
export const more = (id,label='查看全部') => `<a class="link" href="#${id}">${label}${icon('arrow')}</a>`
export const empty = message => `<div class="empty">${icon('consignments')}${escape(message || '暂无记录')}</div>`
export const field = (label,name,value='',attrs='',wide=false) =>
  `<label class="${wide?'wide':''}"><span>${label}</span><input required name="${name}" value="${escape(value)}" ${attrs}></label>`
export const area = (label,name,value='',rows=4) =>
  `<label class="wide"><span>${label}</span><textarea name="${name}" required rows="${rows}">${escape(value)}</textarea></label>`
export const select = (label,name,options,value='') =>
  `<select name="${escape(name)}" aria-label="${escape(label)}">${options.map(([k,v])=>`<option value="${escape(k)}" ${k===value?'selected':''}>${escape(v)}</option>`).join('')}</select>`
export const table = (headers,rows,message) => rows.length ? `<div class="scroll"><table><thead><tr>${headers.map(h=>`<th scope="col">${h}</th>`).join('')}</tr></thead>
<tbody>${rows.map(row=>`<tr>${row.map(c=>`<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : empty(message)
export const statusNames = {
  live:'竞拍中',sold:'已成交',unsold:'流拍',withdrawn:'已撤拍',upcoming:'待开拍',
  frozen:'冻结中',refunding:'退款中',refunded:'已退回',forfeited:'已扣除',
  pending:'待付款',paid:'已支付',closed:'超时关闭',offline:'线下到账',
  deposit:'收取',auto:'原路自动退回',manual:'手动退还',forfeit:'违约没收',
  vip:'VIP 免保',ordinary:'普通买家',disabled:'已注销'
}
export function tag(status){
  const kind = ['live','paid','offline','refunded','已上拍','已结算','auto','manual'].includes(status) ? 'green'
    : ['closed','forfeit','forfeited','已退回'].includes(status) ? 'red'
    : ['pending','refunding','frozen','vip','新提交','审核中','upcoming','deposit'].includes(status) ? 'gold':''
  return `<span class="status ${kind}">${escape(Object.hasOwn(statusNames,status)?statusNames[status]:status)}</span>`
}
export const stats = metrics => `<section class="panel stats">${metrics.map(([label,value,caption,glyph])=>
  `<article><div class="metric">${escape(label)}${icon(glyph)}</div><strong>${escape(value)}</strong><small>${escape(caption)}</small></article>`).join('')}</section>`
export const imageURL = value => /^(?:\/assets\/[a-z0-9_./-]+|https:\/\/[^\s'"<>]+)$/i.test(value) ? value : '/admin/leaf.svg'
export const lotCell = lot => `<div class="item"><img src="${escape(imageURL(lot.image))}" alt=""><div><div class="wrap">${escape(lot.title)}</div><small class="code">LOT ${escape(lot.no)}</small></div></div>`
export const clock = lot => ['live','upcoming'].includes(lot.status)
  ? `<span class="timer" data-end="${Number(lot.endAt)}"></span>${lot.extended?'<small class="red">已延时 30 秒</small>':''}`
  : tag(lot.status)
export const tick = now => document.querySelectorAll('[data-end]').forEach(node=>{
  const seconds=Math.max(0,Math.ceil((Number(node.dataset.end)-now)/1000))
  node.textContent=seconds ? [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(n=>String(n).padStart(2,'0')).join(':') : '等待结拍'
  node.classList.toggle('red', seconds<=300)
})
export function downloadCSV(headers,rows) {
  // Prefix spreadsheet formula-like cells, including values pasted into reason fields.
  const csvCell = cell => {
    const value = String(cell ?? '')
    return '"' + (/^\s*[=+\-@\t\r]/.test(value) ? "'" : '') + value.replaceAll('"','""') + '"'
  }
  const content = [headers,...rows].map(row=>row.map(csvCell).join(',')).join('\r\n')
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob(['\uFEFF',content],{type:'text/csv;charset=utf-8'}))
  link.download = '保证金收支明细账-' + stamp(Date.now(),true).slice(0,10) + '.csv'
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),1000)
}
