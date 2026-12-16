import { esc, num, sum, pct, ymd, dt, dur, icon, panel, table } from './ui.js'

const second = 1000
const date = value => Date.parse(value)
const addDays = (start, days) => {
  const next = new Date(start)
  next.setDate(next.getDate() + days)
  return next.getTime()
}
const rounded = n => Math.round(n * 1000) / 1000
const signed = n => (rounded(n) > 0 ? '+' : '') + num(rounded(n), 3)
const avg = data => data.length ? rounded(sum(data, n => n) / data.length) : null
const rate = (n, d) => d ? pct(n, d) : null
const percent = n => n == null ? '—' : num(n, 1) + '%'
const duration = n => n == null ? '—' : dur(n)
const observedStates = ['运行中','空闲','故障','待机','检修','急停']
const levels = [['紧急','#ff6b7a'],['重要','#ff9b52'],['一般','#f8cb5c'],['提示','#4b9bff']]

function periodBins(start, end) {
  const days = Math.round((end - start) / 86400000)
  const hourly = days === 1
  const step = Math.max(1, Math.ceil(days / 31))
  const bins = []
  for (let t = start; t < end;) {
    const next = Math.min(end, hourly ? t + 3600000 : addDays(t, step))
    const label = hourly ? String(new Date(t).getHours()).padStart(2, '0') + ':00' : ymd(t).slice(5)
    const name = hourly ? ymd(t) + ' ' + label : step === 1 ? ymd(t) : ymd(t) + ' 至 ' + ymd(next - 1)
    bins.push({t,next,label,name,weight:0,observed:0,run:0})
    t = next
  }
  return bins
}

function trend(bins) {
  const max = Math.max(0, ...bins.map(d => d.weight))
  const unit = Math.pow(10, Math.floor(Math.log10(max || 1)))
  const top = Math.ceil((max || 1) / unit * 2) * unit / 2
  const step = Math.ceil(bins.length / 8)
  const axis = (position, format) => '<div class="rp-axis ' + position + '">' +
    Array.from({length:5},(_,i) => '<span>' + format(1-i/4) + '</span>').join('') + '</div>'
  const bars = [], points = []
  let line = '', connected = false
  bins.forEach((b, i) => {
    const x = (i + .5) / bins.length * 100, util = rate(b.run,b.observed)
    const label = esc(b.name + '　作业量 ' + num(b.weight,3) + ' t　利用率 ' + percent(util) + '　运行 ' + dur(b.run))
    const align = (i + .5) / bins.length
    const placement = align < .34 ? 'rp-near' : align > .66 ? 'rp-far' : ''
    bars.push('<div class="rp-slot ' + placement + '" tabindex="0" aria-label="' + label + '"><i style="height:' +
      Math.min(100, b.weight / top * 100) + '%"></i>' +
      '<span class="rp-hint">' + esc(b.name) + '<br>作业量　' + num(b.weight,3) + ' t<br>利用率　' + percent(util) + '<br>运行　　' + dur(b.run) + '</span>' +
      (i % step === 0 ? '<small>' + b.label + '</small>' : '') + '</div>')
    if (util != null) {
      line += (connected ? ' L' : ' M') + x + ',' + (100 - util)
      points.push('<b style="left:' + x + '%;bottom:' + util + '%"></b>')
    }
    connected = util != null
  })
  return `<div class="rp-trend" role="group" aria-label="柱状图为完成重量，折线为设备利用率">
    ${axis('rp-left',x => num(top*x,3))}${axis('rp-right',x => x*100 + '%')}
    <div class="rp-plot">${bars.join('')}
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <path vector-effect="non-scaling-stroke" d="${line}" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>${points.join('')}
    </div></div>`
}

function alarmBreakdown(alarms, counts, response, handling, waiting, open) {
  let total = 0
  const colors = counts.map((n,i) => {
    const from = total; total += n
    return levels[i][1] + ' ' + from / alarms.length * 100 + '% ' + total / alarms.length * 100 + '%'
  })
  const ring = alarms.length ? 'conic-gradient(' + colors.join(',') + ')' : 'var(--line)'
  const metrics = [['平均响应',duration(response)],['平均处理',duration(handling)],['待确认',waiting + ' 条'],['未关闭',open + ' 条']]
  return `<div class="rp-alert">
    <div class="rp-dist"><div class="rp-ring" style="background:${ring}"><div><strong>${alarms.length}</strong>报警总数</div></div>
    <div class="rp-levels">${levels.map(([title,color],i) =>
      `<div><i style="background:${color}"></i>${title}<b>${counts[i]}</b><span>${percent(rate(counts[i], alarms.length))}</span></div>`).join('')}</div>
    </div><div class="rp-timings">${metrics.map(([label,v]) => `<div>${label}<b>${v}</b></div>`).join('')}</div></div>`
}

function card(symbol, title, value, detail, accent) {
  return `<article class="rp-card" style="--accent:${accent}">
    <div>${icon(symbol,17)}${title}</div><strong>${value}</strong><small>${detail}</small></article>`
}

function tally(ledger) {
  const value = type => rounded(sum(ledger.filter(e => e.type === type), e => e.delta))
  // 转堆两端可能只有一端符合区域筛选。以同组两端的较大绝对值计一次搬运量。
  const groups = new Map()
  let received = 0, sent = 0
  for (const e of ledger) {
    if (e.type !== '转堆') continue
    const key = e.groupId || e.taskId || e.id
    const pair = groups.get(key) || [0,0]
    if (e.delta > 0) { pair[0] += e.delta; received += e.delta }
    else { pair[1] -= e.delta; sent -= e.delta }
    groups.set(key,pair)
  }
  return [value('入库'), -value('出库') || 0, rounded(sum([...groups.values()], v => Math.max(...v))),
    rounded(received), rounded(sent), value('盘点'), value('调整'), rounded(sum(ledger, e => e.delta))]
}
function countBy(items, by) {
  const out = new Map()
  for (const item of items) {
    const key = by(item)
    out.set(key,(out.get(key) || 0) + 1)
  }
  return [...out].sort((a,b) => b[1]-a[1])
}
function shareList(items) {
  if (!items.length) return '<div class="rp-none">所选期间没有设备故障报警</div>'
  const total = sum(items, v => v[1])
  return '<div class="rp-share">' + items.map(([key,n]) =>
    `<div><span>${esc(key)}</span><div><i style="width:${pct(n,total)}%"></i></div><b>${n} 条</b><small>${pct(n,total)}%</small></div>`
  ).join('') + '</div>'
}

export function report(s, {since, until, craneId = '', area = '', material = ''}) {
  const start = date(since + 'T00:00:00'), end = addDays(date(until + 'T00:00:00'), 1)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end)
    return {html:'<div class="rp-none">请检查起止日期，结束日期应晚于或等于开始日期。</div>', rows:[]}
  const now = date(s.now), stop = Math.min(end, now)
  const inRange = v => !!v && date(v) >= start && date(v) < end && date(v) <= now
  const byCrane = id => !craneId || id === craneId
  const piles = new Map(s.piles.map(p => [p.id,p]))
  const belongs = id => !area || piles.get(id)?.area === area
  const assignments = new Map(s.tasks.map(t => [t.id,t.craneId]))
  const tasks = s.tasks.filter(t => byCrane(t.craneId) && (!material || t.material === material)
    && (belongs(t.from) || belongs(t.to)))
  const created = tasks.filter(t => inRange(t.createdAt))
  const statusCount = status => created.filter(t => t.status === status).length
  const errors = statusCount('异常结束'), done = statusCount('已完成'), cancelled = statusCount('已取消')
  const completed = tasks.filter(t => t.status === '已完成' && inRange(t.endedAt))
  const weight = rounded(sum(completed, t => t.actual))
  const avgRun = avg(completed.map(t => t.runSeconds))
  const started = created.filter(t => t.startedAt)
  const avgWait = avg(started.map(t => t.waitSeconds))
  const pending = created.filter(t => !t.startedAt && !t.endedAt)
  const waitingTime = avg(pending.map(t => t.waitSeconds))
  const completion = rate(done,created.length)
  const alarms = s.alarms.filter(a => inRange(a.time) && byCrane(a.craneId) && (!area || (a.area || piles.get(a.pileId)?.area) === area) &&
    (!material || (a.material || piles.get(a.pileId)?.material) === material))
  const ledger = s.ledger.filter(e => inRange(e.time) && byCrane(assignments.get(e.taskId)) && belongs(e.pileId) && (!material || e.material === material))
  const bins = periodBins(start,end)
  for (const task of completed) {
    const t = date(task.endedAt)
    const bin = bins.find(b => b.t <= t && t < b.next)
    if (bin) bin.weight = rounded(bin.weight + task.actual)
  }

  const devices = s.cranes.filter(c => byCrane(c.id)).map(c => {
    const seconds = Object.fromEntries(observedStates.map(v => [v,0]))
    for (const entry of s.segments) {
      if (entry.craneId !== c.id || !Object.hasOwn(seconds,entry.status)) continue
      const left = Math.max(date(entry.start),start), right = Math.min(date(entry.end || s.now),stop)
      if (right <= left) continue
      seconds[entry.status] += (right-left)/second
      for (const bin of bins) {
        const overlap = Math.max(0, Math.min(right, bin.next) - Math.max(left,bin.t)) / second
        bin.observed += overlap
        if (entry.status === '运行中') bin.run += overlap
      }
    }
    const observed = sum(Object.values(seconds), n => n)
    const missing = Math.max(0, (stop - start) / second - observed)
    const count = completed.filter(t => t.craneId === c.id).length
    const jobs = tasks.filter(t => t.craneId === c.id && inRange(t.startedAt)).length
    return {name:c.name, jobs, count, seconds, observed, missing, util:rate(seconds.运行中,observed)}
  })
  const observed = sum(devices,d => d.observed), run = sum(devices,d => d.seconds.运行中)
  const util = rate(run,observed)
  const levelCounts = levels.map(([key]) => alarms.filter(a => a.level === key).length)
  const elapsed = (a,field) => a[field] ? Math.max(0,date(a[field])-date(a.time)) / second : null
  const responses = alarms.map(a => elapsed(a,'ackAt')).filter(t => t != null)
  const handling = alarms.map(a => elapsed(a,'closedAt')).filter(t => t != null)
  const response = avg(responses), handled = avg(handling)
  const waiting = alarms.length - responses.length, open = alarms.length - handling.length
  const repeated = countBy(alarms,a => JSON.stringify([a.craneId || '', a.pileId || '', a.title]))
    .filter(([,n]) => n>1).map(([key,n]) => {
      const [crane,pile,title] = JSON.parse(key)
      return [title,[crane,pile].filter(Boolean).join(' / ') || '系统',n,n-1]
    })
  const repeatedCount = sum(repeated,item => item[3])
  const faults = countBy(alarms.filter(a => a.category === '设备故障'), a =>
    s.cranes.find(c => c.id === a.craneId)?.name || a.craneId || '未指定设备')
  const movement = [...new Set(ledger.map(e => e.material))].map(name =>
    [name, ...tally(ledger.filter(e => e.material === name))])
  const totals = tally(ledger)
  if (movement.length) movement.push(['合计',...totals])
  const inventoryHeader = ['物料','入库','出库','转堆量','转入','转出','盘点差异','调整','库存净变动']
  const deviceHeader = ['天车','作业次数','完成次数','利用率','运行','空闲','故障停机','待机','检修','急停','缺测']
  const duplicateHeader = ['报警名称','设备 / 料堆','发生次数','重复次数']
  const notes = [
    '按本地日期统计，含起止两日。任务按创建日分组，完成率以当前已完成数除以创建数，含取消单。完成次数、作业量和平均执行时长按完成日统计，执行不含暂停。',
    '作业次数按期间首次启动的任务计数。平均等待为已启动任务从创建到首次执行的时长。未启动且未结束的任务单列。跨区任务命中来源或目标任一区即计一次，跨区结果不能直接相加。',
    '利用率为运行时长占有效观测时长的比例。各状态按区间交集累计，缺测和未来时段不参与分母。设备状态无法可靠归属区域或物料，仅按日期和天车筛选。',
    '报警按发生日统计，响应截至首次确认，处理截至关闭，均仅对有对应时间的样本求平均。同一设备、料堆和名称在区间内自第二次起计重复。报警物料缺失时按料堆当前归属推断。',
    '库存按记账日统计。转堆按同一单据计一次，转入与转出按所选库位分别汇总。盘点差异为实盘减账面。筛选天车时，仅计关联任务的流水。缺少筛选维度的记录不计入对应统计。'
  ]
  const cards = [
    card('Weight','完成作业量',num(weight,3) + '<em> t</em>', '完成 ' + completed.length + ' 单　平均执行 ' + duration(avgRun),'var(--blue)'),
    card('ClipboardCheck','任务完成率',percent(completion), '创建 ' + created.length + ' 单　已完成 ' + done + ' 单','var(--green)'),
    card('Gauge','设备利用率',percent(util),'累计运行 ' + duration(run),'#52c8f5'),
    card('BellRing','报警总数',alarms.length + '<em> 条</em>','待确认 ' + waiting + ' 条　重复 ' + repeatedCount + ' 次','#ffb352')
  ].join('')
  const legend = '<div class="rp-key"><span>作业量（t）</span><span>利用率</span></div>'
  const summary = [['异常结束',errors+' 单'],['已取消',cancelled+' 单'],['平均等待',duration(avgWait)],['未启动',pending.length+' 单'],['当前平均等待',duration(waitingTime)]]
  const cells = devices.map(d => [esc(d.name),d.jobs,d.count,
    '<span class="rp-util">' + percent(d.util) + '</span>', ...observedStates.map(st => duration(d.seconds[st])), duration(d.missing)])
  const html = `<div class="rp">
    <div class="rp-cards">${cards}</div>
    <div class="rp-pair">
    ${panel('ChartNoAxesCombined','作业与运行趋势',trend(bins) + '<div class="rp-breakdown">' + summary.map(([k,v])=>'<div>'+k+'<b>'+v+'</b></div>').join('')+'</div>',legend)}
    ${panel('ChartPie','报警等级与处置',alarmBreakdown(alarms,levelCounts,response,handled,waiting,open))}
    </div>
    ${panel('Activity','设备运行明细',table(deviceHeader,cells),'<small class="rp-note">状态时长仅按天车、日期统计</small>')}
    ${panel('ArrowLeftRight','物料收发与结存变化',table(inventoryHeader,movement.map(([name,...numbers]) => [esc(name),...numbers.map((value,i) => i<5 ? num(value,3) : signed(value))]),'所选期间没有匹配的库存流水'),'<small class="rp-note">单位为吨，转堆按单据去重</small>','rp-stock')}
    <div class="rp-pair">
    ${panel('Bell','重复报警',table(duplicateHeader,repeated.map(r=>r.map(esc)),'所选期间没有重复报警'))}
    ${panel('Wrench','设备故障分布',shareList(faults))}
    </div>
    <details class="rp-method"><summary>统计口径与数据范围</summary>${notes.map(n=>'<p>'+n+'</p>').join('')}</details>
  </div>`
  // CSV 既保留汇总口径，也保留筛选后的工作量与库存流水，支持逐单核对。
  const rows = [
    ['料场作业统计','开始日期',since,'结束日期',until,'数据截至',dt(s.now,true)],
    ['天车',craneId||'全部','区域',area||'全部','物料',material||'全部'],
    [],['任务指标','数值','单位'],['创建任务',created.length,'单'],['其中已完成',done,'单'],
    ['完成率',completion ?? '无样本','%'],['异常结束',errors,'单'],['已取消',cancelled,'单'],
    ['期间完成',completed.length,'单'],['确认作业量',weight,'t'],['累计执行',sum(completed,t=>t.runSeconds),'秒'],
    ['平均执行',avgRun??'无样本','秒'],['平均等待',avgWait??'无样本','秒'],['未启动',pending.length,'单'],
    ['当前平均等待',waitingTime??'无样本','秒'],['设备利用率',util??'无样本','%'],
    [],['时间段','作业量（t）','运行（秒）','观测（秒）','利用率（%）'],
    ...bins.map(b => [b.name,b.weight,rounded(b.run),rounded(b.observed),rate(b.run,b.observed)??'无样本']),
    [],deviceHeader.map((v,i)=>i>3?v+'（秒）':i===3?v+'（%）':v),
    ...devices.map(d => [d.name,d.jobs,d.count,d.util??'无样本',...observedStates.map(k=>rounded(d.seconds[k])),rounded(d.missing)]),
    [],inventoryHeader.map((v,i)=>i?v+'（t）':v),...movement,
    [],['报警总数','待确认','未关闭','平均响应（秒）','平均处理（秒）','重复次数',...levels.map(v=>v[0])],
    [alarms.length,waiting,open,response??'无样本',handled??'无样本',repeatedCount,...levelCounts],
    [],duplicateHeader,...repeated,[],['设备','设备故障数'],...faults,
    [],['期间完成任务','完成时间','天车','来源','目标','物料','确认量（t）','执行（秒）','等待（秒）'],
    ...completed.map(t => [t.id,dt(t.endedAt,true),t.craneId,t.from,t.to,t.material,t.actual,t.runSeconds,t.waitSeconds]),
    [],['库存流水','记账时间','单据','任务','料堆','物料','类型','变动（t）','期初（t）','期末（t）'],
    ...ledger.map(e=>[e.id,dt(e.time,true),e.groupId||e.taskId||e.id,e.taskId,e.pileId,e.material,e.type,e.delta,e.before,e.after]),
    [],['统计口径'],...notes.map(n => [n])
  ]
  return {html,rows}
}
