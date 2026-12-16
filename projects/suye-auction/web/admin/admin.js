
import {action,area,clock,downloadCSV,escape as e,field,icon,imageURL,price,select,stamp,statusNames,table,tag,tick} from './ui.js'
import {filters,groups,ledgerSummary,overview,pages,results,rowsFor,settings,stages,stepFields,unresolved} from './pages.js'

const $ = selector=>document.querySelector(selector)
const main=$('#main'), modal=$('#modal'), warning=$('#warning')
const key='suye.admin.token'
let token=sessionStorage.getItem(key)
let data,page,filter,search,offset=0,sequence=0,toastTimeout
const moneyFields = ['deposit','commission','interval','startPrice','shipping']
const demoImages = ['白玉平安扣','碧玉手镯','青白玉山水牌','白玉莲花','糖玉瑞兽','墨玉牌','青玉圆珠手串','黄玉如意']
const encode = encodeURIComponent
const configPage = ()=>page==='session' || page==='rules'
const validationError = text=>{throw new Error(text)}
const now = ()=>Date.now()+offset

async function request(path,body,retry=true) {
  const login = path==='/api/demo/login'
  if (!login && !token) {
    token=(await request('/api/demo/login',{role:'admin'},false)).token
    sessionStorage.setItem(key,token)
  }
  const headers = login ? {} : {Authorization:'Bearer '+token}
  if (body) headers['Content-Type']='application/json'
  const response = await fetch(path,{method:body?'POST':'GET',cache:'no-store',headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000)})
  if (retry && !body && [401,403].includes(response.status)) {
    token=null
    sessionStorage.removeItem(key)
    return request(path,undefined,false)
  }
  const payload=await response.json().catch(()=>({error:'服务暂时不可用，请稍后重试。'}))
  if (!response.ok || payload.error) throw new Error(payload.error || '请求失败，请稍后重试。')
  return payload
}
function toast(message,link=false) {
  const el=$('#toast')
  clearTimeout(toastTimeout)
  el.innerHTML=e(message)+(link?'　<a href="#orders/attention"><u>查看订单</u></a>':'')
  el.hidden=false
  toastTimeout=setTimeout(()=>{el.hidden=true},link?5500:2400)
}
function nav() {
  const closed=unresolved(data).length
  const group=groups.find(([,ids])=>ids.includes(page))[0]
  $('#crumb').innerHTML=`${group}<span>/</span><b>${pages[page][0]}</b>`
  $('#nav').innerHTML=groups.map(([label,ids])=>`<h4>${label}</h4>${ids.map(id=>
    `<a href="#${id}" ${page===id?'aria-current="page"':''}>${icon(id)}${id==='ledger'?'保证金明细账':pages[id][0]}${id==='orders'&&closed?`<b>${closed}</b>`:''}</a>`).join('')}`).join('')
  if (page==='notifications') sessionStorage.setItem('suye.admin.lastNotice',String(data.notifications[0]?.id || ''))
  $('#bell').classList.toggle('unread',data.notifications.length>0 && sessionStorage.getItem('suye.admin.lastNotice')!==data.notifications[0]?.id)
}
function updateResults() {
  const rows=rowsFor(data,page,filter,search)
  const left=$('#results .scroll')?.scrollLeft || 0
  $('#results').innerHTML=results(data,page,rows)
  if ($('#results .scroll')) $('#results .scroll').scrollLeft=left
  $('#count').textContent='共 '+rows.length+' 条'
  if (page==='ledger') {
    $('#summary').innerHTML=ledgerSummary(rows)
    $('[data-action="export"]').disabled=!rows.length
  }
  tick(now())
}
function render() {
  if (!data) return
  nav()
  const [name,caption]=pages[page]
  document.title=name+' · 素叶拍卖'
  const extra=page==='lots'?action('new','新增拍品','','btn primary','add')
    :page==='ledger'?action('export','导出当前明细','','btn primary','download'):''
  const date=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'long',day:'numeric',weekday:'long'}).format(data.now)
  const head=`<div class="pagehead"><div><h1>${name}</h1><p>${caption||date+'　·　北京时间'}</p></div>
    <div class="flex">${configPage()?'':`<span class="updated">${stamp(data.now).slice(6)} 更新</span>${action('refresh','刷新','','btn','refresh')}`}${extra}</div></div>`
  if (page==='overview') main.innerHTML=head+overview(data)
  else if (configPage()) main.innerHTML=head+settings(data,page)
  else {
    const choices=[['',page==='ledger'?'全部类型':'全部状态'],...(filters[page]||[])]
    if (page==='deposits') choices.push(['review','待人工处理'])
    if (page==='orders') choices.push(['attention','超时待核实'])
    const placeholder=page==='lots'?'搜索拍品名称或 LOT 号':page==='users'?'搜索买家昵称或用户 ID':'输入编号或关键词搜索'
    main.innerHTML=head+`<div id="summary"></div><section class="panel"><div class="toolbar">
      <div class="search">${icon('search')}<input type="search" id="search" placeholder="${placeholder}" aria-label="${placeholder}" value="${e(search)}"></div>
      ${filters[page]?select('筛选记录','filter',choices,filter):''}<span class="muted" id="count"></span></div>
      <div id="results"></div></section>`
    updateResults()
  }
  tick(now())
}
function route() {
  const [target,raw]=location.hash.slice(1).split('/')
  page=Object.hasOwn(pages,target)?target:'overview'
  let requested=''
  try { requested=decodeURIComponent(raw || '') } catch {}
  filter=(filters[page]?.some(([k])=>k===requested) || page==='deposits' && requested==='review' || page==='orders' && requested==='attention') ? requested:''
  search=''
  if (modal.open) modal.close()
  document.body.classList.remove('menu-open')
  render()
  window.scrollTo(0,0)
}
async function sync(silent=false) {
  const start=++sequence
  try {
    const result=await request('/api/admin')
    if (start!==sequence) return
    offset=result.now-Date.now()
    const overdue=unresolved(result).filter(row=>!data?.orders.some(old=>old.id===row.id && old.status==='closed'))
    const newlyClosed=data && overdue.length
    data=result
    warning.hidden=true
    if (silent && ($('#search') || configPage())) {
      if ($('#search')) {
        updateResults()
        $('.updated').textContent=stamp(data.now).slice(6)+' 更新'
      }
      nav()
    } else render()
    if (newlyClosed && !modal.open) {
      showDialog('订单超时提醒',`<div class="detail">${overdue.length} 笔订单已达到 72 小时付款期限，请联系买家核实。<a class="link" href="#orders/attention">查看超时订单 ${icon('arrow')}</a></div>`)
    } else if (overdue.length && page==='overview') {
      toast(`${overdue.length} 笔订单超时关闭，请核实履约情况`,true)
    }
  } catch (error) {
    if (start!==sequence) return
    warning.hidden=false
    warning.innerHTML=`${e(error.message)}　${action('refresh','重试')}`
    if (!data) main.innerHTML='<div class="loading">无法加载运营数据，请检查本地服务。</div>'
  }
}
function showDialog(title,body,large=false) {
  modal.classList.toggle('large',large)
  modal.innerHTML=`<div class="dialog-head"><h2 id="dialog-title">${e(title)}</h2><button type="button" data-action="close" class="icon-btn" aria-label="关闭">${icon('close')}</button></div>${body}`
  if(!modal.open) modal.showModal()
  modal.scrollTop=0
}
function operation(key,id,title,body,submit,danger=false,large=false) {
  showDialog(title,`<form data-form="${key}" data-id="${e(id)}"><div class="form-body">${body}</div>
    <div class="form-error" role="alert" hidden></div>
    <div class="dialog-actions">${action('close','取消','','btn')}<button type="submit" class="btn ${danger?'danger':'primary'}">${submit}</button></div></form>`,large)
}
function assets(n){
  const url=`/assets/jade-${n}`
  return {images:Array.from({length:8},(_,i)=>url+(i?'-'+(i+1):'')+'.jpg').join('\n'),video:url+'.mp4'}
}
function newLot() {
  operation('new','','新增拍品',`<div class="fields">
    ${field('拍品名称','title','','maxlength="100"',true)}
    ${field('起拍价（元）','startPrice','','type="number" min="0" step="1"')}
    ${field('运费（元）','shipping',20,'type="number" min="0" step="1"')}
    ${field('长 × 宽 × 厚','spec','','maxlength="100" placeholder="如 52 × 32 × 9 mm"')}
    ${field('重量','weight','','maxlength="60" placeholder="如 36.2 g"')}
    <label class="wide"><span>套用本地演示素材</span>${select('演示素材','preset',demoImages.map((title,i)=>[String(i+1),title]))}</label>
    ${area('图片地址（每行一张，首图为封面，最多 8 张）','images',assets(1).images,4)}
    <label class="wide"><span>视频地址（选填）</span><input name="video" value="${assets(1).video}"></label>
    ${area('拍品介绍','description','',3)}</div>
    <div class="hint">保存后即加入当前专场末尾。素材可使用 /assets/ 路径或 HTTPS 地址。</div>`,'发布拍品',false,true)
}
async function detail(id) {
  const {lot,bids}=await request('/api/lots/'+encode(id)+'?poll=1')
  showDialog('拍品详情与出价记录',`<div class="detail">
    <div class="item"><img src="${e(imageURL(lot.image))}" alt=""><div><h3>${e(lot.title)}</h3><small>LOT ${e(lot.no)}　·　${e(lot.spec)}　·　${e(lot.weight)}</small>
    <div class="flex">${tag(lot.status)}<b>${price(lot.price)}</b>${['live','upcoming'].includes(lot.status)?clock(lot):''}</div></div></div>
    <p>${e(lot.description)}</p>
    <div class="muted">起拍价 ${price(lot.startPrice)}　·　运费 ${price(lot.shipping)}　·　结拍 ${stamp(lot.endAt,true)}</div>
    <div class="section-title compact"><h3>公开流水 · ${bids.length} 条</h3>${action('detail','刷新流水',lot.id,'link','refresh')}</div></div>
    ${table(['流水编号','匿名号牌','公开价格','出价时间'],bids.map(b=>[e(b.id),e(b.plate),price(b.price),stamp(b.at,true)+'.'+String(b.at%1000).padStart(3,'0')]),'还没有出价记录')}`,true)
  tick(now())
}
function confirmAction(key,id) {
  const map={
    withdraw:['lots','撤拍拍品','保留原结拍时段，取消相关提醒，撤拍后无法继续出价。','已核对拍品及撤拍原因','确认撤拍'],
    offline:['orders','登记线下到账','请核对公司账户收款凭证。登记后仍需在保证金管理中另行办理退还。','已确认对公账户足额到账','确认到账'],
    refund:['deposits','手动退还保证金','本操作将按原渠道退回整笔保证金。','已核对所有订单和对公到账凭证','确认退还'],
    forfeit:['deposits','违约没收保证金','超时关闭不直接判定违约。已线下付款的买家，请先在成交订单中登记到账。','已与买家沟通并核实违约事实','确认扣除']
  }
  const [collection,title,tip,check,label]=map[key]
  const row=data[collection].find(row=>row.id===id)
  const owner=data.users.find(u=>u.id===row.userId)
  const caption=row.title || (owner?.nickname || row.userId)+' · '+row.sessionId
  operation(key,id,title,`<div><strong>${e(caption)}${row.amount?'　'+price(row.amount):''}</strong><p class="muted wrap">${e(id)}${row.userId?'　·　'+e(row.userId):''}</p></div>
    <div class="hint">${tip}${key==='withdraw'?'':' 财务操作仅用于模拟，不会实际划款。'}</div>
    <label><span>${key==='offline'?'到账说明 / 凭证编号':'处理原因'}（记入审计日志）</span><textarea name="reason" required maxlength="500" rows="3"></textarea></label>
    <label class="confirm"><input type="checkbox" required>${check}</label>`,label,['withdraw','forfeit'].includes(key))
}
function stepValues(){
  return Array.from(document.querySelectorAll('#step-list .step-row'),row=>[row.querySelector('[name="floor"]').value,row.querySelector('[name="step"]').value])
}
function exportLedger() {
  const rows=rowsFor(data,'ledger',filter,search)
  downloadCSV(['流水编号','保证金编号','用户 ID','专场 ID','收支类型','金额（元）','北京时间','处理原因'],
    rows.map(row=>[row.id,row.depositId,row.userId,row.sessionId,statusNames[row.type] || row.type,row.amount,stamp(row.at,true),row.reason]))
}
const yuan = value=>'¥'+Number(value).toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2})
const amountKeys = ['hammer','commission','expenses']
function updateSettlement(form) {
  const section=form.querySelector('#settlement')
  const settling=form.elements.status.value==='已结算'
  section.hidden=section.disabled=!settling
  form.querySelector('[type=submit]').textContent=settling?'保存并锁定核算单':'更新进度'
  if (!settling) return
  const inputs=amountKeys.map(key=>form.elements[key])
  const [hammer,commission,expenses]=inputs.map(input=>Math.round(input.valueAsNumber*100))
  const net=hammer-commission-expenses
  const valid=inputs.every(input=>input.validity.valid)
  const output=section.querySelector('output')
  output.textContent=!valid?'待填写':net<0?'扣费超过成交额':yuan(net/100)
  output.classList.toggle('red',valid && net<0)
  return net
}
function consignment(row){
  const intro=`<div><h3>${e(row.title)}</h3><p class="muted">${e(row.id)} · ${e(row.userId)} · ${e(row.phone)} · ${stamp(row.at,true)}</p></div>
    <p class="prose">${e(row.description)}</p>`
  const entry=row.settlement
  if (entry) {
    showDialog('拍后核算单',`<div class="detail">${intro}
      <div class="settlement-line">本地核算单号 <b>${e(entry.reference)}</b></div>
      <div class="settlement-line">成交总额 <b>${yuan(entry.hammer)}</b></div>
      <div class="settlement-line">佣金金额 <b>− ${yuan(entry.commission)}</b></div>
      <div class="settlement-line">其他费用 <b>− ${yuan(entry.expenses)}</b></div>
      <div class="settlement-line net">应付委托人 <strong>${yuan(entry.net)}</strong></div>
      ${entry.note?`<p class="prose">备注　${e(entry.note)}</p>`:''}
      <div class="muted">核算时间　${stamp(entry.at,true)}　·　已锁定</div>
      <div class="hint">此单仅记录本地核算结果，未执行实际划款。请以银行凭证核对付款情况。</div></div>`)
    return
  }
  const attrs='type="number" step="0.01" inputmode="decimal"'
  operation('stage',row.id,'送拍申请',`${intro}<label><span>拍卖进度</span>${select('拍卖进度','status',stages.map(s=>[s,s]),row.status)}</label>
    <fieldset id="settlement" class="fields" disabled hidden>
      ${field('本地核算单号','reference','','maxlength="100"')}
      ${field('成交总额（元）','hammer','',attrs+' min="0.01"')}
      ${field('佣金金额（元）','commission','0',attrs+' min="0"')}
      ${field('其他费用（元）','expenses','0',attrs+' min="0"')}
      <div class="wide settlement-line net">预估应付委托人 <output aria-live="polite">待填写</output></div>
      <label class="wide"><span>核算备注（选填）</span><input name="note" maxlength="500"></label>
      <div class="wide hint">保存后核算单将锁定，无法修改。本地核算不会实际划款。</div>
    </fieldset>
    <div class="muted">保存后委托人会收到进度通知。上拍和付款需另行办理。</div>`,'更新进度')
  updateSettlement(modal.querySelector('form'))
}
function handleAction(button){
  const {action:key,id}=button.dataset
  switch (key) {
    case 'menu':document.body.classList.toggle('menu-open');break
    case 'close':modal.close();break
    case 'refresh':return sync()
    case 'detail':return detail(id)
    case 'new':newLot();break
    case 'withdraw':case 'refund':case 'forfeit':case 'offline':confirmAction(key,id);break
    case 'export':exportLedger();break
    case 'vip':{
      const user=data.users.find(row=>row.id===id)
      operation('vip',id,user.vip?'取消 VIP 资格':'开通 VIP 资格',
        `<div><strong>${e(user.nickname)}</strong>　${e(id)}</div>
        <div class="hint">${user.vip?'取消后，未缴纳本场保证金的买家将无法继续出价。':'该买家可免缴参拍保证金。已缴保证金仍按原规则处理。'}</div>
        <input type="hidden" name="vip" value="${!user.vip}">`,user.vip?'确认取消':'确认开通')
      break
    }
    case 'stage':consignment(data.consignments.find(c=>c.id===id));break
    case 'add-step':{
      const steps=stepValues()
      if (steps.length>=64) return toast('最多设置 64 档')
      const [floor,step]=steps.at(-1)
      steps.push([Number(floor)+Number(step)*10,step])
      $('#step-list').innerHTML=stepFields(steps)
      $('#step-list .step-row:last-child input').focus()
      break
    }
    case 'remove-step':
      button.closest('.step-row').remove()
      $('#step-list').innerHTML=stepFields(stepValues())
      break
  }
}


async function save(form) {
  const key=form.dataset.form,id=encode(form.dataset.id || '')
  const button=form.querySelector('[type="submit"]')
  if (!key || button.disabled) return
  const error=form.querySelector('.form-error')
  error.hidden=true
  const body=Object.fromEntries(new FormData(form))
  const paths={
    session:'session',agreement:'session',rules:'session',new:'lots',withdraw:'lots/'+id+'/withdraw',
    vip:'users/'+id+'/vip',stage:'consignments/'+id+'/status',refund:'deposits/'+id+'/refund',
    forfeit:'deposits/'+id+'/forfeit',offline:'orders/'+id+'/offline'
  }
  button.disabled=true
  try {
    for(const [name,value] of Object.entries(body)){
      body[name]=value.trim()
      if(!body[name] && !['video','note'].includes(name)) validationError('请完整填写表单，不可仅输入空格。')
      if(moneyFields.includes(name)) body[name]=Number(value)
    }
    if (key==='stage' && body.status==='已结算'){
      const net=updateSettlement(form)
      if (!Number.isSafeInteger(net) || net<0) validationError('请核对金额，佣金及其他费用之和不可超过成交总额。')
      const {hammer,commission,expenses,reference,note}=body
      body.settlement={hammer:Number(hammer),commission:Number(commission),expenses:Number(expenses),reference,note}
      for(const name of [...amountKeys,'reference','note']) delete body[name]
    } else if (key==='rules'){
      body.steps=stepValues().map(row=>row.map(Number))
      delete body.floor
      delete body.step
      if (body.steps.some(([floor],i)=>i>0 && floor<=body.steps[i-1][0])) validationError('每一档的起点必须大于上一档。')
    } else if (key==='new'){
      body.images=body.images.split(/\r?\n/).map(x=>x.trim()).filter(Boolean)
      if (body.images.length>8 || !body.images.length) validationError('请填写 1 至 8 张图片地址。')
      body.image=body.images[0]
      delete body.preset
    } else if (key==='vip') body.vip=body.vip==='true'
    else if (key==='agreement'){
      if (body.version===data.version) validationError('请先填写新的协议版本号。')
    }
    await request('/api/admin/'+paths[key],body)
    if (modal.contains(form)) modal.close()
    if (key==='new') { search='';filter='';history.replaceState(null,'','#lots') }
    await sync()
    toast(({refund:'保证金已模拟退还',forfeit:'保证金已模拟扣除',offline:'已登记线下到账',withdraw:'拍品已撤拍',new:'拍品已发布'})[key] || '操作已保存')
  } catch (err) {
    error.textContent=err.message
    error.hidden=false
    error.scrollIntoView({block:'nearest'})
  } finally {
    button.disabled=false
  }
}
document.addEventListener('submit',event=>{
  event.preventDefault()
  save(event.target)
})
document.addEventListener('click',event=>{
  const button=event.target.closest('[data-action]')
  if (button) Promise.resolve().then(()=>handleAction(button)).catch(error=>{
    if (modal.open) {
      const box=modal.querySelector('.form-error,.hint') || modal.appendChild(document.createElement('p'))
      box.classList.add('form-error')
      box.textContent=error.message
      box.hidden=false
    } else toast(error.message)
  })
  if (event.target.closest('nav a')) document.body.classList.remove('menu-open')
})
document.addEventListener('input',({target})=>{
  if (target.closest('#settlement')) {
    target.form.querySelector('.form-error').hidden=true
    updateSettlement(target.form)
  }
  if (target.id==='search') {search=target.value; updateResults()}
  if (target.name==='floor'){
    const upper=target.closest('.step-row').previousElementSibling?.querySelector('.upper')
    if (upper) upper.textContent=target.value ? Number(target.value).toLocaleString('zh-CN') : '—'
  }
})
document.addEventListener('change',({target})=>{
  if (target.name==='status') {
    target.form.querySelector('.form-error').hidden=true
    updateSettlement(target.form)
  }
  if (target.name==='filter') {
    filter=target.value
    history.replaceState(null,'','#'+page+(filter?'/'+encode(filter):''))
    updateResults()
  }
  if (target.name==='preset') {
    const media=assets(target.value)
    modal.querySelector('[name="images"]').value=media.images
    modal.querySelector('[name="video"]').value=media.video
  }
})
document.addEventListener('keydown',event=>{
  if (event.key==='Escape') document.body.classList.remove('menu-open')
})
$('#bell').innerHTML=icon('notifications')
$('.preview').insertAdjacentHTML('beforeend',icon('open'))
$('.menu').innerHTML=icon('menu')
window.addEventListener('hashchange',route)
route()
sync()
setInterval(()=>tick(now()),500)
setInterval(()=>{
  if (data && !document.hidden && !modal.open && !document.querySelector('form button:disabled')) sync(true)
},8000)
