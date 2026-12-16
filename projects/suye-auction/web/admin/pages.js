
import {action,area,clock,empty,escape as e,field,icon,lotCell,more,num,price,stamp,stats,statusNames,table,tag} from './ui.js'

export const groups = [
  ['工作台', ['overview','notifications']],
  ['拍卖运营', ['lots','session','rules','consignments']],
  ['交易与财务', ['orders','deposits','ledger']],
  ['用户与安全', ['users','proxies','audit']]
]
export const pages = {
  overview:['运营总览',''],
  notifications:['消息提醒','查看系统生成的结拍提醒、催付及运营通知。演示环境仅记录站内消息。'],
  lots:['拍品管理','查看实时出价与结拍时间。撤拍拍品保留原定的结拍时段。'],
  session:['专场设置','维护当前专场的保证金、佣金和须知。'],
  rules:['竞拍与协议','设置跨档加价、结拍间隔及交易协议版本。'],
  consignments:['征集送拍','核对委托人的拍品资料，记录审核、上拍和结算进度。'],
  users:['买家管理','通过用户 ID 或昵称查找买家。VIP 可免缴参拍保证金，仍须完成实名与签约。'],
  proxies:['代理出价','仅管理员可查阅代理上限。请勿向其他竞买人披露。'],
  audit:['审计日志','查阅系统记录的业务操作、执行时间及处理原因。'],
  orders:['成交订单','单件结拍满 48、71 小时催付，满 72 小时未付款则关闭订单。'],
  deposits:['保证金管理','整场结束后处理保证金。对公到账需先在成交订单中登记。'],
  ledger:['保证金收支明细账','按入账类型核对保证金收支。违约没收单独列示，不重复计入收款。']
}
const options = keys => keys.map(k=>[k,Object.hasOwn(statusNames,k)?statusNames[k]:k])
export const stages = ['新提交','审核中','已上拍','已结算','已退回']
export const filters = {
  lots:options(['live','upcoming','sold','unsold','withdrawn']), orders:options(['pending','paid','closed','offline']),
  deposits:options(['frozen','refunding','refunded','forfeited']), ledger:options(['deposit','auto','manual','forfeit']),
  users:options(['ordinary','vip']), consignments:options(stages)
}
const total = (rows,field='amount') => rows.reduce((sum,row)=>sum+Number(row[field]||0),0)
export const userStatus = user => user.closed || user.disabled ? 'disabled' : user.vip ? 'vip' : 'ordinary'
const formatID = value => `<small title="${e(value)}">${e(value)}</small>`
const person = (data,id) => {
  const user=data.users.find(row=>row.id===id)
  return user?`${e(user.nickname || '未设置昵称')}${formatID(id)}`:e(id || '系统')
}
const actor = row=>row.actor==='admin'?'管理员':row.actor==='system'?'系统':e(row.actor || '—')
const eventLabel = row => e(row.action)
const recent = rows => [...rows].sort((a,b)=>b.at-a.at)
const active = row => ['live','upcoming'].includes(row.status)
export const forfeited = (data,order) => data.deposits.some(d=>d.sessionId===order.sessionId && d.userId===order.userId && d.status==='forfeited')
export const unresolved = data=>data.orders.filter(row=>row.status==='closed' && !forfeited(data,row))
export function canHandle(data,dep) {
  if(dep.status!=='frozen' || (dep.sessionId===data.session.id && data.lots.some(active))) return ''
  const orders=data.orders.filter(row=>row.sessionId===dep.sessionId && row.userId===dep.userId)
  if (orders.some(row=>row.status==='closed') && !orders.some(row=>row.status==='pending')) return 'forfeit'
  if (orders.some(row=>row.status==='offline') && orders.every(row=>['offline','paid'].includes(row.status))) return 'refund'
  return ''
}
const currentAmount = lot => ['unsold','withdrawn'].includes(lot.status) ? '—' : `<span class="price">${price(lot.price ?? lot.startPrice)}</span><small>${lot.status==='sold'?'成交价':lot.bidCount?'当前价':'起拍价'}</small>`
export function overview(data) {
  const {lots,session,orders,consignments,deposits,audit}=data
  const live=lots.filter(row=>row.status==='live')
  const open=lots.filter(active).sort((a,b)=>a.endAt-b.endAt)
  const frozen=deposits.filter(row=>row.status==='frozen')
  const tasks=[
    ['orders','超时关闭订单',unresolved(data).length,'attention'],
    ['consignments','新送拍申请',consignments.filter(row=>row.status==='新提交').length,'新提交'],
    ['deposits','保证金待处理',deposits.filter(row=>canHandle(data,row)).length,'review']
  ]
  const auction=live.length?'竞拍中':open.length?'即将开拍':'已结拍'
  const feed = recent(audit).slice(0,5)
  const rows = (open.length ? open : lots).slice(0,6).map(row=>[
    lotCell(row),currentAmount(row),num(row.bidCount),clock(row),action('detail','详情',row.id)
  ])
  return stats([
    ['在拍拍品',num(live.length),'本场共 '+lots.length+' 件','lots'],
    ['累计出价',num(total(lots,'bidCount')),'本场公开出价记录','hammer'],
    ['待付订单金额',price(total(orders.filter(row=>row.status==='pending'))),'全部专场 · '+orders.filter(row=>row.status==='pending').length+' 笔','orders'],
    ['冻结保证金',price(total(frozen)),'全部专场 · '+frozen.length+' 笔','deposits']
  ]) + `<div class="dashboard"><section class="panel">
    <div class="hero"><div class="flag">${auction}</div><h2>${e(session.title)}</h2>
    <p>保证金 ${price(session.deposit)}　·　佣金 ${e(session.commission)}%　·　${num(session.views)} 次围观</p>
    ${more('session','专场设置')}</div>
    <div class="section-title"><h3>${open.length?'即将结拍':'结拍记录'}</h3>${more('lots','全部拍品')}</div>
    ${table(['拍品','公开价格','出价次数',open.length?'距结拍':'结果','操作'],rows,'本场尚无拍品')}
  </section><div class="stack">
    <section class="panel"><div class="section-title"><h3>运营待办</h3></div>
    ${tasks.map(([id,label,count,status])=>`<a class="todo" href="#${id}/${encodeURIComponent(status)}"><span class="tile">${icon(id)}</span>${label}<strong>${count}</strong>${icon('arrow')}</a>`).join('')}</section>
    <section class="panel"><div class="section-title"><h3>近期操作</h3>${more('audit')}</div>
      ${feed.length?`<div class="stream">${feed.map(row=>`<div class="event">${eventLabel(row)} · ${actor(row)}<small>${stamp(row.at)}</small></div>`).join('')}</div>`:empty('暂无操作日志')}
    </section></div></div>`
}
export function ledgerSummary(rows) {
  const by = k=>rows.filter(row=>row.type===k)
  return stats([['deposit','保证金收取','ledger'],['auto','原路自动退回','refresh'],['manual','手动退还','deposits'],['forfeit','违约没收','orders']]
    .map(([k,label,glyph])=>[label,price(total(by(k))),by(k).length+' 笔',glyph]))
}
export function rowsFor(data,page,filter,search) {
  const rows = page==='lots'||page==='users' ? data[page] : recent(data[page])
  return rows.filter(row=>{
    if (filter==='review') return Boolean(canHandle(data,row))
    if (filter==='attention') return row.status==='closed' && !forfeited(data,row)
    const status = page==='users' ? userStatus(row) : page==='ledger'?row.type:row.status
    return !filter || status===filter
  }).filter(row=>{
    const user = data.users.find(user=>user.id===row.userId)
    const lot = data.lots.find(lot=>lot.id===row.lotId)
    const terms = [row.id,row.userId,row.no,row.title,row.message,row.action,row.reason,row.nickname,row.sessionId,row.depositId,row.actor,user?.nickname,lot?.title,lot?.no,row.settlement?.reference]
    return !search || terms.some(value=>String(value ?? '').toLowerCase().includes(search.trim().toLowerCase()))
  })
}
export function results(data,page,rows) {
  const name = row=>person(data,row.userId)
  const at = row=>stamp(row.at,true)
  const session = row=>e(row.sessionId || '—')
  const money = row=>`<b class="price">${price(row.amount)}</b>`
  const note = row=>`<div class="wrap">${e(row.reason || '—')}</div>`
  const specs={
    lots:[['拍品','状态','公开价格','出价 / 围观','领先号牌','结拍时间','操作'],row=>[
      lotCell(row),tag(row.status),currentAmount(row),num(row.bidCount)+' / '+num(row.views),e(row.leader||'—'),
      stamp(row.endAt)+(active(row)?`<small>${clock(row)}</small>`:''),
      `<div class="flex">${action('detail','详情',row.id)}${active(row)?action('withdraw','撤拍',row.id,'link red'):''}</div>`
    ]],
    users:[['买家 / 用户 ID','手机号','实名认证','交易协议','身份','操作'],row=>[
      `<div class="item"><span class="initial">${e((row.nickname || '客').slice(0,1))}</span><div>${person(data,row.id)}</div></div>`,
      e((row.phone || '—').replace(/^(\d{3})\d{4}/,'$1****')),row.verified?'已认证':'待认证',row.signed?'已签约':'待签约',tag(userStatus(row)),
      userStatus(row)==='disabled'?'—':action('vip',row.vip?'取消 VIP':'设为 VIP',row.id)
    ]],
    consignments:[['送拍名称 / 编号','委托人','联系电话','提交时间','当前进度','应付净额','操作'],row=>[
      `<div class="wrap">${e(row.title)}${formatID(row.id)}</div>`,name(row),e(row.phone),at(row),tag(row.status),
      row.settlement?price(row.settlement.net)+formatID(row.settlement.reference):'—',action('stage',row.settlement?'查看核算单':'查看申请',row.id)
    ]],
    orders:[['成交拍品 / 订单号','买家','专场 ID','应付金额','付款期限','状态','操作'],row=>[
      `<div class="wrap">${e(row.title)}${formatID(row.id)}</div>`,name(row),session(row),money(row),stamp(row.dueAt,true),tag(row.status),
      forfeited(data,row)?'保证金已扣除':['closed','pending'].includes(row.status)?action('offline','登记线下到账',row.id):'—'
    ]],
    deposits:[['保证金编号','买家','专场 ID','金额','缴纳时间','状态','操作'],row=>{
      const op=canHandle(data,row)
      return [`<div class="identifier">${e(row.id)}</div>`,name(row),session(row),money(row),at(row),tag(row.status),
        op==='refund'?action(op,'手动退还',row.id):op==='forfeit'?action(op,'确认违约',row.id,'link red'):row.status==='frozen'?'<span class="muted">等待结算</span>':'—']
    }],
    ledger:[['流水编号','买家','专场 ID','收支类型','金额','记账时间','原因'],row=>[
      e(row.id),name(row),session(row),tag(row.type),money(row),at(row),note(row)
    ]],
    proxies:[['拍品','买家','代理上限','设置时间','操作'],row=>{
      const lot=data.lots.find(l=>l.id===row.lotId)
      return [lot?lotCell(lot):e(row.lotId),name(row),price(row.limit),at(row),lot?action('detail','核对流水',lot.id):'—']
    }],
    audit:[['记录编号','记录时间','操作人','业务操作','关联用户','原因 / 详情'],row=>[
      e(row.id),at(row),actor(row),eventLabel(row),row.userId?name(row):'—',note(row)
    ]],
    notifications:[['记录时间','接收用户','提醒内容'],row=>[at(row),name(row),`<div class="wrap">${e(row.message)}</div>`]]
  }
  const [headers,fn]=specs[page]
  return table(headers,rows.map(fn),'暂无符合条件的记录')
}
export function stepFields(steps){
  return steps.map(([floor,step],i)=>`<div class="step-row">
    <input name="floor" type="number" step="1" min="0" aria-label="第 ${i+1} 档起点" value="${e(floor)}" required ${i===0?'readonly':''}>
    <b class="upper">${steps[i+1]?num(steps[i+1][0]):'无上限'}</b>
    <input name="step" type="number" step="1" min="1" aria-label="第 ${i+1} 档步幅" value="${e(step)}" required>
    ${i?`<button type="button" class="icon-btn" aria-label="删除第 ${i+1} 档" data-action="remove-step">${icon('close')}</button>`:'<span></span>'}
  </div>`).join('')
}
const configPanel = (key,label,body,submit) => `<form data-form="${key}" class="panel">
  <div class="section-title"><h3>${label}</h3></div>
  <div class="form-body">${body}</div><div class="form-error" role="alert" hidden></div>
  <div class="form-footer"><button class="btn primary" type="submit">${submit}</button></div></form>`
export function settings(data,page){
  const {session:s,version,steps,agreement}=data
  if (page==='session') return `<div class="stack config">${configPanel('session','专场信息',`
    <div class="fields">${field('专场名称','title',s.title,'maxlength="100"',true)}
    ${field('副标题','subtitle',s.subtitle,'maxlength="100"',true)}
    ${area('专场介绍','description',s.description,3)}
    ${field('定额保证金（元）','deposit',s.deposit,'type="number" min="1" step="1"')}
    ${field('买家佣金（%）','commission',s.commission,'type="number" min="0" max="100" step="0.01"')}
    ${area('拍卖须知','notice',s.notice,5)}${area('免责声明','disclaimer',s.disclaimer,5)}</div>
    <div class="muted">专场 ID　${e(s.id)}　 · 　预展地址　${e(s.address)}<br>开拍　${stamp(s.startAt,true)}　 · 　末件结拍　${stamp(s.endAt,true)}</div>
    <div class="hint">修改定额保证金仅适用于后续缴纳的款项，已缴的保证金仍保留原金额。</div>`,'保存专场设置')}</div>`
  return `<div class="stack config">${configPanel('rules','竞拍规则',`
    <div class="fields">${field('结拍间隔（秒）','interval',s.interval,'type="number" min="30" max="86400" step="1"')}</div>
    <div class="hint">结拍前最后 10 秒内有效出价，仅延时一次，原结拍时间增加 30 秒。后续拍品同步顺延。</div>
    <div class="steps"><div class="step-row"><b>起点（含）</b><b>上限（不含）</b><b>加价幅度（元）</b></div>
    <div id="step-list" class="steps">${stepFields(steps)}</div></div>
    <div>${action('add-step','添加阶梯','','btn','add')}</div>`,'保存竞拍规则')}
    ${configPanel('agreement','交易协议',`<div class="hint">变更正文时须更新版本号。发布新版本后，用户下次参拍前需重新签署。</div>
    ${field('当前协议版本','version',version,'maxlength="40"')}${area('交易协议正文','agreement',agreement,12)}`,'发布协议')}</div>`
}
