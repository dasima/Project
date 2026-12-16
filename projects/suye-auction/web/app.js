const $ = s => document.querySelector(s)
const all = s => [...document.querySelectorAll(s)]
const main=$('#main'), sheet=$('#sheet')
const esc = x => String(x ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const money = n => '¥' + Number(n).toLocaleString('zh-CN',{maximumFractionDigits:2})
const pad = n => String(n).padStart(2,'0')
function date(ms,seconds=false) {
  const d=new Date(Number(ms)+28800000)
  return `${pad(d.getUTCMonth()+1)}月${pad(d.getUTCDate())}日 ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}${seconds?':'+pad(d.getUTCSeconds()):''}`
}
const iconPaths={
  search:'<circle cx="10.6" cy="10.6" r="7.4"/><path d="m16 16 5 5"/>',
  eye:'<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  bell:'<path d="M4 17h16c-2-2-2-4-2-7a6 6 0 0 0-12 0c0 3 0 5-2 7Zm6 3q2 3 4 0M12 2v2"/>',
  heart:'<path d="M12 21C9 18 2 13 2 8a5 5 0 0 1 10-1A5 5 0 0 1 22 8c0 5-7 10-10 13Z"/>',
  clock:'<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>',
  map:'<path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.7"/>',
  right:'<path d="m9 5 7 7-7 7"/>',left:'<path d="m15 5-7 7 7 7"/>',down:'<path d="m5 9 7 7 7-7"/>',
  arrow:'<path d="M3 12h18m-7-6 7 6-7 6"/>',close:'<path d="m5 5 14 14M5 19 19 5"/>',
  grid:'<rect x="3" y="3" width="7" height="7" rx=".7"/><rect x="14" y="3" width="7" height="7" rx=".7"/><rect x="3" y="14" width="7" height="7" rx=".7"/><rect x="14" y="14" width="7" height="7" rx=".7"/>',
  list:'<path d="M8 5h13M8 12h13M8 19h13M3 5h1M3 12h1M3 19h1"/>',
  file:'<path d="M5 3h10l4 4v14H5ZM9 12h6m-6 4h6M14 3v5h5"/>',
  gavel:'<path d="m11 4 9 9m-10-8 4-4 9 9-4 4zM15 10l-12 12-2-2L13 8M9 21h13"/>',
  user:'<circle cx="12" cy="8" r="4.5"/><path d="M3 21q.5-7 9-7t9 7"/>',
  home:'<path d="m2 11 10-9 10 9M5 9v12h14V9m-9 12v-7h4v7"/>',
  shield:'<path d="m12 2 8 3v6q0 7-8 11-8-4-8-11V5ZM8 11l3 3 5-5"/>',
  picture:'<rect x="3" y="3" width="18" height="18" rx="2"/><path d="m3 17 6-6 4 4 3-3 5 5"/><circle cx="15" cy="8" r="1.6"/>',
  care:'<path d="M4 16v-5a8 8 0 0 1 16 0v5q0 5-8 5"/><rect x="2" y="11" width="4" height="7" rx="2"/><rect x="18" y="11" width="4" height="7" rx="2"/>'
}
const ico=(name,size=20)=>`<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${iconPaths[name]}</svg>`
const btn=(act,label,cls='',value='')=>`<button data-act="${act}" data-value="${esc(value)}" class="${cls}">${label}</button>`
const ib=(act,icon,title,value='',cls='')=>`<button data-act="${act}" data-value="${esc(value)}" class="icon ${cls}" title="${title}" aria-label="${title}">${ico(icon)}</button>`
const status={live:'竞拍中',sold:'已成交',unsold:'已流拍',withdrawn:'已撤拍',upcoming:'预展中',pending:'待付款',paid:'已付款',offline:'线下已付',closed:'已关闭',frozen:'冻结中',refunding:'退款中',refunded:'已退回',forfeited:'已扣除'}
const roles={buyer:'已交保买家',new:'首次参拍',vip:'VIP 买家'}
let token='',role=sessionStorage.getItem('suye.role')||'buyer',cat,me,detail,offset=0,sort='no',direction=1,layout='grid',term='',slide=0,filter='all',media=0,bidMode='live',lastStep=0,routeId=0,toastId,returnToBid=false,loading=false
const route=()=>location.hash.slice(1)||'home'
const page=()=>route().split('/')[0]
const now=()=>Date.now()+offset
function toast(s){if(sheet.open){let box=sheet.querySelector('.dialog-error');if(!box){box=document.createElement('div');box.className='dialog-error';box.setAttribute('role','alert');sheet.append(box)}box.textContent=s;return}$('#toast').textContent=s;$('#toast').classList.add('on');clearTimeout(toastId);toastId=setTimeout(()=>$('#toast').classList.remove('on'),2900)}
async function api(path,body) {
  const t=Date.now()
  const res=await fetch('/api'+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:body?JSON.stringify(body):undefined})
  const obj=await res.json()
  if(!res.ok)throw Object.assign(new Error(obj.error||'服务暂不可用'),{status:res.status})
  if(obj.now)offset=obj.now-(Date.now()+t)/2
  return obj
}
async function login(r){
  const v=await api('/demo/login',{role:r})
  token=v.token;role=r;sessionStorage.setItem('suye.role',r)
}
function modal(title,body,wide=false){
  document.querySelector('#toast').classList.remove('on')
  sheet.className=wide?'wide':''
  sheet.innerHTML=`<div class="modalHead"><h2 id="sheet-title">${esc(title)}</h2>${ib('close','close','关闭')}</div><div class="modalBody">${body}</div>`
  if(!sheet.open)sheet.showModal()
  sheet.scrollTop=0
}
sheet.addEventListener('click',e=>{if(e.target===sheet && (e.clientX<sheet.getBoundingClientRect().left||e.clientX>sheet.getBoundingClientRect().right))sheet.close()})
function tick(){
  for(const el of all('[data-end]')){
    const n=Math.max(0,Math.ceil((Number(el.dataset.end)-now())/1000))
    el.textContent=[Math.floor(n/3600),Math.floor(n/60)%60,n%60].map(pad).join(':')
    el.classList.toggle('urgent',n<=10)
  }
}
const count=end=>`<time data-end="${Number(end)}"></time>`
const total=(key)=>cat.lots.reduce((s,l)=>s+l[key],0)
function shell(){
  const nav=[['home','拍卖首页','home'],['watch','我的关注','heart'],['sell','征集送拍','gavel'],['help','竞拍指南','file']]
  const link=([id,name,icon],mobile=false)=>`<a class="${page()===id?'active':''}" href="#${id}">${mobile?ico(icon):''}${name}</a>`
  const u=me.user
  $('#header').innerHTML=`<div class="wrap top"><a href="#home" class="brand"><img src="/assets/suye.svg" alt=""><div>素叶拍卖<small>SUYE AUCTIONS</small></div></a><nav>${nav.map(x=>link(x)).join('')}</nav><div class="tools">${ib('search','search','搜索拍品')}${ib('messages','bell','消息中心','',me.notifications.length?'dot':'')}<a class="account" href="#mine"><span class="avatar">${esc(u.nickname?.[0]||'素')}</span><span>${esc(u.nickname)}</span>${ico('down',13)}</a></div></div>`
  $('#mobile').innerHTML=[...nav.slice(0,3),['mine','我的','user']].map(n=>link(n,true)).join('')
}
function hero(){
  const s=cat.session, [title,...rest]=s.title.split('·')
  const closing=cat.lots.find(l=>l.status==='live')
  return `<section class="hero"><img class="scenery" src="/assets/hero${slide?'-'+(slide+1):''}.jpg" alt="和田玉器与青绿山水"><div class="heroText"><div class="eyebrow"><span></span> 素叶 · 限时拍卖</div><h1>${esc(title.trim())}<span class="seal">素<br>叶</span></h1><div class="edition">${esc(rest.join('·').trim()||s.subtitle)}</div>
  <p>${closing?`<i></i> 竞拍中 <b></b> <span class="endCaption">${date(closing.endAt)} 起陆续结拍</span>`:cat.lots.some(x=>x.status==='upcoming')?date(s.startAt)+' 开拍':'本场已结束'}</p>
  ${btn('session','专场详情 '+ico('arrow',19),'gold')}</div>
  <div class="pager">${ib('prev','left','上一张')}<span id="number">0${slide+1}</span><em></em>03${ib('next','right','下一张')}</div></section>
  <div class="facts">
  <span>${ico('gavel')}<small>拍品</small><strong>${cat.lots.length} 件</strong></span>
  <span>${ico('shield')}<small>保证金</small><strong>${money(s.deposit)}</strong></span>
  <span><small>买家佣金</small><strong>${s.commission}%</strong></span>
  <span>${ico('eye')}<small>围观</small><strong>${Number(s.views??total('views')).toLocaleString()}</strong></span>
  ${btn('map',ico('map',18)+' 预展导航','factLink')}${btn('rules',ico('file',18)+' 拍卖须知','factLink')}</div>`
}
function setSlide(n){
  slide=(n+3)%3
  if(!$('.scenery'))return
  $('.scenery').src='/assets/hero'+(slide?'-'+(slide+1):'')+'.jpg'
  $('#number').textContent='0'+(slide+1)
}
const priceName=l=>l.status==='sold'?'成交价':l.bidCount?'当前价':'起拍价'
function heart(l){const on=me.favorites.includes(l.id);return ib('follow','heart',on?'取消关注':'关注拍品',l.id,'heart '+(on?'on':''))}
function card(l){
  return `<article class="card"><a href="#lot/${esc(l.id)}"><div class="cover"><img src="${esc(l.image)}" alt="${esc(l.title)}" loading="lazy"><span class="badge ${l.status}">${status[l.status]}</span></div>
    <div class="info"><div class="micro">LOT ${esc(l.no)}</div><h3>${esc(l.title)}</h3><div class="spec">${esc(l.spec)}　${esc(l.weight)}</div>
    <div class="prices"><span>${priceName(l)} <strong>${money(l.price)}</strong></span><small>${l.bidCount} 次出价</small></div>
    <div class="meta">${l.status==='live'?ico('clock',15)+count(l.endAt):status[l.status]}<span>${ico('eye',15)} ${l.views}</span></div></div></a>${heart(l)}</article>`
}
function renderGrid() {
  const watch=page()==='watch'
  let lots=cat.lots.filter(l=>(!term||(l.title+' LOT '+l.no).toLowerCase().includes(term.toLowerCase())))
  if(watch)lots=lots.filter(l=>filter==='history'?me.history.includes(l.id):me.favorites.includes(l.id)&&(filter==='all'||(filter==='live')===(l.status==='live'||l.status==='upcoming')))
  lots.sort((a,b)=>direction*(Number(a[sort])-Number(b[sort])))
  if(watch&&filter==='history'&&sort==='no')lots.sort((a,b)=>me.history.indexOf(a.id)-me.history.indexOf(b.id))
  const sorts=[['no','默认排序'],['price','价格'],['bidCount','出价次数'],['views','围观次数']]
  $('#catalog').innerHTML=`<div class="toolbar"><div class="row"><h2>${watch?'关注与足迹':term?'搜索结果':'拍品目录'}</h2><span class="num">${lots.length} 件</span></div><div class="sorts">${sorts.map(([k,t])=>btn('sort',t+(k==='no'?'':`<small>${sort===k?(direction===1?'↑':'↓'):'⇅'}</small>`),sort===k?'selected':'',k)).join('')}<div class="layout">${ib('layout','grid','网格视图','grid',layout==='grid'?'selected':'')}${ib('layout','list','列表视图','list',layout==='list'?'selected':'')}</div></div></div>
    ${watch?`<div class="tabs">${[['all','全部关注'],['live','拍卖中'],['past','已结拍'],['history','浏览记录']].map(([k,t])=>btn('filter',t,k===filter?'selected':'',k)).join('')}</div>`:''}
    ${term?btn('clear','“'+esc(term)+'”　×','tag'):''}
    <div class="lots ${layout}">${lots.map(card).join('')||'<p class="empty">暂无符合条件的拍品</p>'}</div>`
  tick()
}
function guide(){
  return `<div class="copy"><h3>如何参拍</h3><p>首次出价请填写演示身份和联系方式，阅读交易协议并手写签名，再勾选专场须知和免责声明，模拟缴纳保证金。VIP 免交保证金。</p>
   <h3>实时出价与代理出价</h3><p>首次竞价从起拍价开始。代理按阶梯应价，绝不超过设定上限。同价先到者优先。取消代理仅撤回未用额度，已公开的出价继续有效。</p>
   <h3>延时与结算</h3><p>最后 10 秒内有效出价将延长 30 秒，每件仅一次，后续拍品依次顺延。中拍后请在 72 小时内完成付款。</p>
   <h3>拍卖须知</h3><p>${esc(cat.session.notice)}</p><h3>免责声明</h3><p>${esc(cat.session.disclaimer)}</p>
   <div class="row">${btn('steps','竞价阶梯','outline')}${btn('agreement','交易协议','outline')}${btn('care','联系客服','outline')}</div></div>`
}
function sessionInfo(){
  const s=cat.session
  modal(s.title,`<div class="copy"><p>${esc(s.description)}</p><p>开拍　${date(s.startAt)}<br>末件结拍　${date(s.endAt,true)}<br>结拍间隔　${s.interval} 秒<br>${cat.lots.length} 件拍品　·　${total('bidCount')} 次出价　·　${s.views} 次围观<br>保证金 ${money(s.deposit)}　·　买家佣金 ${s.commission}%</p>${btn('map',ico('map')+esc(s.address),'text')}<h3>拍卖须知</h3><p>${esc(s.notice)}</p><h3>免责声明</h3><p>${esc(s.disclaimer)}</p></div>${btn('join','查看参拍资格','primary full')}`)
}

function displayMedia(){
  const l=detail.lot
  $('#stage').innerHTML=`<img id="photo" src="${esc(l.images[media])}" alt="${esc(l.title)} · ${media+1}">${ib('backimg','left','上一幅')}${ib('nextimg','right','下一幅')}<small>${media+1} / ${l.images.length}</small>`
  $('#thumbs').innerHTML=l.images.map((url,i)=>btn('thumb',`<img src="${esc(url)}" alt="第 ${i+1} 幅">`,i===media?'current':'',i)).join('')
}
function drawLot(){
  const l=detail.lot
  main.innerHTML=`<div class="crumb"><a href="#home">拍品目录</a> ${ico('right',13)} LOT ${esc(l.no)}</div>
  <section class="lotbox"><div><div id="stage"></div><div id="thumbs"></div></div><div class="bidbox">
    <div class="spread"><span class="micro">LOT ${esc(l.no)}</span><div class="row" id="actions">${heart(l)}${ib('poster','picture','生成海报')}${ib('care','care','客服')}</div></div>
    <h1>${esc(l.title)}</h1><p class="spec">${esc(l.spec)}　·　${esc(l.weight)}　·　${l.views} 次围观</p>
    <div id="trade"></div><div class="spread costs">保证金 ${money(cat.session.deposit)}　 佣金 ${cat.session.commission}%　 运费 ${money(l.shipping)} ${btn('steps','竞价阶梯 '+ico('right',14),'text')}</div>
    <div id="panel"></div><div class="spread historyTitle"><h3>出价记录 <small id="nbids"></small></h3>${btn('records','全部记录 '+ico('right',14),'text')}</div><div id="history"></div>
  </div></section>
  <section class="lower"><h2>拍品赏析</h2><p>${esc(l.description)}</p><small>以下为演示图与照片轮播视频，尺寸、色泽仅作界面示意。</small>
    ${l.video?`<video controls playsinline preload="none" poster="${esc(l.image)}" src="${esc(l.video)}"></video>`:''}
    <div class="details">${l.images.map((url,i)=>`<img loading="lazy" src="${esc(url)}" alt="${esc(l.title)} 细节 ${i+1}">`).join('')}</div>
    <h2>专场介绍</h2><p>${esc(cat.session.description)}</p><div class="row">${btn('session','专场详情','outline')}${btn('rules','帮助中心','outline')}</div></section>`
  displayMedia()
  if(detail.mine.leading)bidMode='proxy'
  drawTrade()
}
function rows(max){
  const latest=detail.lot.status
  return detail.bids.slice(0,max).map((b,i)=>`<div class="record"><span>${esc(b.plate)}</span><strong>${money(b.price)}</strong><small>${date(b.at,true)}</small><span>${i===0&&['live','sold'].includes(latest)?(latest==='live'?'领先':'成交'):''}</span></div>`).join('')||'<p class="empty">暂无出价，等待第一位竞买人</p>'
}
function step(p){return cat.steps.findLast(([base])=>base<=p)?.[1]||1}
function minimum(){
  const {lot:l,mine}=detail
  return mine.limit&&bidMode==='proxy'?mine.limit+step(mine.limit):l.nextPrice
}
// Build prices in whole bands so that the previous step at a boundary is exact.
function aligned(p) {
  let from=minimum(),previous=from
  if(!Number.isSafeInteger(p)||p<from||p>1e9)return null
  for(let i=0;i<cat.steps.length&&from<p;i++){
    const band=cat.steps.find(([b])=>b>from)?.[0]??p
    const inc=step(from)
    from+=Math.ceil((Math.min(p,band)-from)/inc)*inc
    previous=from-inc
  }
  return from===p?previous:null
}
function drawTrade(retain=false) {
  const {lot:l,mine}=detail,prev=$('#amount')?.value
  $('#trade').innerHTML=`<div class="quote"><div>${priceName(l)}<strong>${money(l.price)}</strong></div><div>${status[l.status]} ${l.extended?'· 已延时':''}${l.status==='live'?count(l.endAt):''}</div></div><div class="spread muted"><span>起拍 ${money(l.startPrice)}　加价 ${money(l.step)}</span>${date(l.endAt,true)} 结拍</div>`
  if(!retain){
    $('#panel').innerHTML=l.status!=='live'?`<p class="notice">${status[l.status]}，当前不可出价</p>`:`
    <div class="tabs bidtabs">${btn('mode','实时出价',bidMode==='live'?'selected':'','live')}${btn('mode','代理出价',bidMode==='proxy'?'selected':'','proxy')}</div>
    <div class="enter"><div>${btn('minus','−')}<input aria-label="出价金额" id="amount" type="number" inputmode="numeric" value="${minimum()}" min="${minimum()}">${btn('plus','＋')}</div>${btn('bid',bidMode==='live'?'立即出价':'设置代理','primary')}</div>
    <div class="spread hint"><span>${mine.leading?'您已领先。':''}${mine.limit?'我的代理上限 '+money(mine.limit):bidMode==='proxy'?'上限仅您与平台可见，系统按阶梯出价。':'每次加减一档，出价前请核对金额。'}</span>${mine.limit?btn('cancel','取消代理价','text danger'):''}</div>`
  }else if(prev&&$('#amount'))$('#amount').value=prev
  $('#nbids').textContent='('+l.bidCount+')'
  $('#history').innerHTML=rows(3)
  tick()
}
async function refreshLot(force=false){
  const d=detail,id=routeId
  if(!d||page()!=='lot')return
  const incoming=await api('/lots/'+d.lot.id+'?poll=1')
  if(id!==routeId||d!==detail)return
  detail=incoming
  const changed=d.lot.price!==incoming.lot.price||d.lot.status!==incoming.lot.status||d.mine.leading!==incoming.mine.leading||d.mine.limit!==incoming.mine.limit
  if((force||changed)&&detail.mine.leading)bidMode='proxy'
  if(changed&&!force)toast('拍品状态已更新，请核对出价')
  drawTrade(!force&&!changed)
}
function profile(join=false){
  const u=me.user
  const input=(key,title,type='text',ph='')=>`<label>${title}<input name="${key}" type="${type}" placeholder="${ph}" value="${esc(u[key])}" ${key==='realName'&&u.verified?'readonly':''} ${key==='payout'?'':'required'}></label>`
  modal(join?'参拍登记 · 个人资料':'个人资料与收货地址',`<form id="profile"><p class="notice">本地模拟实名认证，请只填写虚构信息。</p>${input('nickname','昵称')}${input('realName','姓名','text','演示用户')}${input('phone','手机','tel','13800000000')}${input('email','邮箱','email','demo@example.com')}${input('address','收货地址','text','示例市示例路 1 号')}${me.consignments.length?input('payout','委托方收款账号（选填）'):''}<button type="submit" class="primary full">${join?'保存并继续':'保存资料'}</button></form>`)
  $('#profile').onsubmit=async e=>{
    e.preventDefault()
    await run(async()=>{
      await api('/profile',Object.fromEntries(new FormData(e.currentTarget)))
      me=await api('/me');shell()
      if(join)return joinStep()
      sheet.close();drawMine();toast('已保存')
    })
  }
}
function handSign(){
  modal('素叶拍卖交易协议',`<div class="agreement" tabindex="0">${esc(cat.agreement)}</div><div class="spread"><small id="sigNote">请滑至协议底部，再手写演示签名</small>${btn('erase','清空','text')}</div><canvas width="840" height="260" id="sign"></canvas><button class="primary full" id="submitSign" disabled>确认签署 · V${esc(cat.version)}</button>`)
  let read=false,drawing=false,ink=false
  const box=$('.agreement'),c=$('#sign'),ctx=c.getContext('2d')
  const update=()=>$('#submitSign').disabled=!read||!ink
  box.onscroll=()=>{
    if(box.scrollHeight-box.scrollTop-box.clientHeight<=3){read=true;$('#sigNote').textContent='已读完，请手写演示签名';update()}
  }
  box.onscroll()
  ctx.strokeStyle='#153e33';ctx.lineCap='round';ctx.lineWidth=5
  const xy=e=>{const r=c.getBoundingClientRect();return [(e.clientX-r.left)*c.width/r.width,(e.clientY-r.top)*c.height/r.height]}
  c.onpointerdown=e=>{if(!read)return toast('请先阅读至协议底部');drawing=true;c.setPointerCapture(e.pointerId);ctx.beginPath();ctx.moveTo(...xy(e))}
  c.onpointermove=e=>{if(drawing){ctx.lineTo(...xy(e));ctx.stroke();ink=true;update()}}
  c.onpointerup=c.onpointercancel=()=>{drawing=false}
  $('[data-act="erase"]').onclick=()=>{ctx.clearRect(0,0,c.width,c.height);ink=false;update()}
  $('#submitSign').onclick=()=>run(async()=>{
    if(!read||!ink)return
    await api('/sign',{version:cat.version,signature:c.toDataURL('image/png')})
    me=await api('/me');joinStep()
  })
}
const ready=()=>me.user.signed&&me.user.verified&&(me.user.vip||me.deposits.some(d=>d.sessionId===cat.session.id&&d.status==='frozen'))
function joinStep(){
  if(!me.user.verified)return profile(true)
  if(!me.user.signed)return handSign()
  if(!ready()){
    modal('缴纳参拍保证金',`<div class="copy"><h3>${esc(cat.session.title)}　${money(cat.session.deposit)}</h3><h3>拍卖须知</h3><p>${esc(cat.session.notice)}</p><h3>免责声明</h3><p>${esc(cat.session.disclaimer)}</p></div>
    <label class="check"><input type="checkbox" id="agreed">我已阅读并同意本场《拍卖须知》与《免责声明》</label><button id="deposit" class="primary full" disabled>模拟支付 ${money(cat.session.deposit)}</button>`)
    $('#agreed').onchange=e=>$('#deposit').disabled=!e.target.checked
    $('#deposit').onclick=()=>run(async()=>{await api('/deposit',{agreed:$('#agreed').checked});me=await api('/me');joinStep()})
    return
  }
  sheet.close()
  if(page()==='mine')drawMine()
  if(returnToBid&&page()==='lot'){returnToBid=false;return confirmBid()}
  toast(me.user.vip?'已签约，VIP 免交保证金':'本场已交保，可直接出价')
}
function confirmBid(){
  if(!$('#amount'))return toast('不在竞拍时间内')
  const amount=Number($('#amount').value)
  if(!$('#amount').value||aligned(amount)===null)return toast('请按竞价阶梯输入金额，最低 '+money(minimum()))
  if(detail.mine.leading&&bidMode==='live')return toast('您已领先，可设置代理上限')
  if(!ready()){returnToBid=true;return joinStep()}
  const l=detail.lot,body={amount,type:bidMode,requestId:crypto.randomUUID()}
  modal(bidMode==='live'?'确认实时出价':'确认代理上限',`<div class="copy"><p>LOT ${esc(l.no)}　${esc(l.title)}</p><h2>${money(amount)}</h2><p>${bidMode==='live'?'有效出价将计入公开记录。':'按阶梯自动应价，可取消未使用的额度。'}${!l.bidCount?'首位出价按起拍价展示。':''}本次为模拟竞价。</p></div><button id="confirm" class="primary full">确认提交</button>`)
  $('#confirm').onclick=()=>run(async()=>{
    try{await api('/lots/'+l.id+'/bid',body);sheet.close();await refreshLot(true);toast(detail?.mine.leading?'出价成功，当前领先':'出价已记录，其他竞买人领先')}
    catch(e){sheet.close();await refreshLot(true);throw e}
  })
}
async function poster(){
  const l=detail.lot,im=new Image()
  im.src=l.image;await im.decode()
  const c=document.createElement('canvas');c.width=720;c.height=1020
  const ctx=c.getContext('2d');ctx.fillStyle='#123d33';ctx.fillRect(0,0,720,1020)
  ctx.fillStyle='#eed6a1';ctx.font='34px SimSun';ctx.fillText('素叶拍卖    /    SUYE AUCTIONS',48,76)
  ctx.drawImage(im,48,120,624,624);ctx.fillStyle='#fff';ctx.font='48px SimSun'
  ctx.fillText('LOT '+l.no+'   '+l.title,48,834,620);ctx.font='26px Microsoft YaHei'
  ctx.fillText('起拍价 '+money(l.startPrice)+'   ·   '+date(l.endAt)+' 预计结拍',48,905,620)
  ctx.fillText('演示专场   ·   结拍时间以拍场为准',48,969)
  const url=c.toDataURL('image/png')
  modal('分享拍品',`<img class="poster" src="${url}" alt="拍品海报"><a class="primary full" href="${url}" download="素叶-LOT${esc(l.no)}.png">下载海报</a>`)
}

const blank=s=>`<p class="muted">${s}</p>`
function drawMine(){
  const u=me.user
  main.innerHTML=`<section class="personal"><div class="spread"><div><span class="micro">${roles[role]} · ${u.signed?'已签约':'未签约'}</span><h1>${esc(u.nickname)}</h1></div>${btn('switch','切换演示身份','outline')}</div>
  <div class="row">${btn('profile','个人资料与地址','outline')}${btn('join','参拍资格','outline')}<a class="outline" href="#watch">关注与足迹</a><a class="outline" href="#help">帮助中心</a></div>
  <h2>我的订单</h2>${me.orders.map(o=>`<div class="item"><div>${esc(o.title)}　${money(o.amount)}<small>${esc(o.id)}　${date(o.dueAt)} 付款截止</small></div><div>${status[o.status]} ${o.status==='pending'?btn('pay','模拟付款','primary',o.id):''}</div></div>`).join('')||blank('暂无订单')}
  <h2>保证金记录</h2>${me.deposits.map(d=>`<div class="item"><div>${d.sessionId===cat.session.id?esc(cat.session.title):'往期专场'}<small>${date(d.at)}　${money(d.amount)}</small></div>${status[d.status]}</div>`).join('')||blank('暂无保证金记录')}
  <h2>我的送拍</h2>${consignments()}<a href="#sell" class="text">征集送拍 →</a>
  <h2>其他</h2><div class="row">${btn('messages','消息中心','outline')}${btn('care','客服与关注','outline')}${btn('remove','注销账号','text danger')}</div></section>`
}
function consignments(){
  return me.consignments.map(c=>`<div class="item"><div>${esc(c.title)}<small>${date(c.at)}　${esc(c.description)}</small>${settlement(c.settlement)}</div><span>${esc(c.status)}</span></div>`).join('')||blank('暂无送拍记录')
}
function sell(){
  main.innerHTML=`<section class="personal"><span class="micro">CONSIGNMENT</span><h1>征集送拍</h1><p class="muted">请简述玉器的材质、来源、尺寸和品相。演示申请会进入本地后台审核。</p>
    <form id="send"><label>拍品名称<input name="title" required maxlength="80"></label><label>拍品信息<textarea rows="4" name="description" required maxlength="800"></textarea></label><label>联系电话<input name="phone" type="tel" pattern="1[0-9]{10}" value="${esc(me.user.phone)}" required></label><button class="primary" type="submit">提交送拍</button></form><h2>拍卖进度与结算</h2>${consignments()}</section>`
  $('#send').onsubmit=e=>{e.preventDefault();const data=Object.fromEntries(new FormData(e.currentTarget));run(async()=>{await api('/consignments',data);me=await api('/me');sell();toast('送拍申请已提交')})}
}
async function draw(){
  const id=++routeId
  sheet.close();returnToBid=false;detail=null
  const [catalog,account]=await Promise.all([api('/catalog'),api('/me')])
  if(id!==routeId)return
  cat=catalog;me=account;shell()
  if(page()==='lot'){
    const d=await api('/lots/'+encodeURIComponent(route().split('/')[1]))
    if(id!==routeId)return
    media=0;bidMode='live';detail=d;drawLot()
  }else if(page()==='mine')drawMine()
  else if(page()==='sell')sell()
  else if(page()==='help')main.innerHTML=`<section class="personal"><span class="micro">BIDDING GUIDE</span><h1>竞拍指南</h1>${guide()}</section>`
  else{main.innerHTML=(page()==='watch'?'':hero())+'<section id="catalog"></section>';renderGrid()}
  window.scrollTo(0,0)
}
function search(){
  modal('搜索拍品',`<form id="find"><label>名称或 LOT 编号<input name="q" autofocus placeholder="例如，白玉或 001" value="${esc(term)}"></label><button class="primary full" type="submit">搜索</button></form>`)
  $('#find').onsubmit=e=>{
    e.preventDefault();term=e.currentTarget.q.value.trim();sheet.close()
    if(page()==='home'){renderGrid();$('#catalog').scrollIntoView()}else location.hash='home'
  }
}
async function run(fn){try{await fn()}catch(e){toast(e.message)}}
const actions={
  close:()=>sheet.close(),prev:()=>setSlide(slide-1),next:()=>setSlide(slide+1),search,session:sessionInfo,
  clear:()=>{term='';renderGrid()},sort:v=>{direction=sort===v&&v!=='no'?-direction:1;sort=v;renderGrid()},
  layout:v=>{layout=v;renderGrid()},filter:v=>{filter=v;renderGrid()},
  follow:async v=>{
    const on=!me.favorites.includes(v)
    await api('/lots/'+v+'/follow',{following:on})
    me=await api('/me')
    if(page()==='lot')$('#actions .heart').outerHTML=heart(detail.lot)
    else if($('#catalog'))renderGrid()
    toast(on?'已加入我的关注':'已取消关注')
  },
  map:()=>{
    const s=cat.session
    const url=`https://apis.map.qq.com/uri/v1/marker?marker=coord:${Number(s.lat)},${Number(s.lng)};title:${encodeURIComponent(s.address)}&referer=suye`
    modal('线下预展',`<p class="copy">${esc(s.address)}</p><p class="muted">预展位置为演示资料。</p><a href="${url}" target="_blank" rel="noreferrer" class="primary full">在腾讯地图中查看 ↗</a>`)
  },
  care:()=>modal('客服与关注',`<div class="copy"><p>小程序可通过微信客服入口咨询拍品、支付和交付问题。当前本地演示未绑定客服、公众号及视频号。</p><a class="text" href="#help" data-act="close">查看竞拍指南 →</a></div>`),
  rules:()=>modal('拍卖须知与帮助',guide()),agreement:()=>modal('交易协议 · V'+cat.version,'<div class="copy legal">'+esc(cat.agreement)+'</div>'),
  steps:()=>modal('竞价阶梯',`<p class="muted">每次按加价前所在的价格区间前进一步，含下限。</p>${cat.steps.map(([base,n],i)=>`<div class="item">${money(base)} ${cat.steps[i+1]?'至 '+money(cat.steps[i+1][0])+' 以下':'及以上'}<strong>+ ${money(n)}</strong></div>`).join('')}`),
  messages:async()=>{me=await api('/me');modal('消息中心',me.notifications.map(n=>`<div class="item"><div>${esc(n.message)}<small>${date(n.at)}</small></div></div>`).join('')||blank('暂无新消息'))},
  switch:()=>modal('切换本地演示身份',Object.entries(roles).map(([id,t])=>btn('role',t+(id===role?'　·　当前':''),'outline full',id)).join('')+'<p class="muted">演示数据保存在本机。请勿填入真实身份或支付资料。</p>'),
  role:async v=>{await login(v);await draw();toast(roles[v])},profile:()=>profile(false),join:()=>{returnToBid=false;joinStep()},
  pay:id=>{const o=me.orders.find(x=>x.id===id);modal('模拟订单付款',`<p>${esc(o.title)}　${money(o.amount)}</p>${btn('paid','确认模拟付款','primary full',id)}`)},
  paid:async id=>{await api('/orders/'+id+'/pay',{});await draw();toast('模拟付款成功')},
  remove:()=>modal('确认注销演示账号？','<p>注销会清空本地资料与关注，保留必要的交易凭证，该身份将无法继续登录。</p>'+btn('removeNow','确认注销','outline danger full')),
  removeNow:async()=>{await api('/account/close',{});token='';sessionStorage.removeItem('suye.role');sheet.close();main.innerHTML='<p class="empty">账号已注销</p>';$('#header').innerHTML='';$('#mobile').innerHTML='';actions.switch()},
  nextimg:()=>actions.thumb((media+1)%detail.lot.images.length),backimg:()=>actions.thumb((media+detail.lot.images.length-1)%detail.lot.images.length),
  thumb:i=>{media=Number(i);displayMedia()},records:()=>modal('全部出价记录',rows()),poster,
  mode:v=>{bidMode=v;drawTrade()},plus:()=>changePrice(1),minus:()=>changePrice(-1),bid:confirmBid,
  cancel:async()=>{await api('/lots/'+detail.lot.id+'/cancel',{});await refreshLot(true);toast('已取消未使用的代理额度，公开出价保留')}
}
function changePrice(dir){
  if(Date.now()-lastStep<210)return
  lastStep=Date.now()
  const box=$('#amount'),p=Number(box.value),previous=aligned(p)
  if(previous===null){box.value=minimum();return toast('已恢复至最低可出价')}
  box.value=dir===1?p+step(p):previous
}
document.addEventListener('click',e=>{
  const el=e.target.closest('[data-act]')
  if(!el||!actions[el.dataset.act]||el.disabled)return
  e.preventDefault()
  el.disabled=true
  run(()=>actions[el.dataset.act](el.dataset.value)).finally(()=>{el.disabled=false})
})
async function boot(){
  try{if(!token)await login(role);await draw()}
  catch(e){main.innerHTML=`<div class="empty">${esc(e.message)}　<a href="#home">返回首页</a> ${btn('switch','切换身份','outline')}</div>`}
}
window.addEventListener('hashchange',boot)
setInterval(tick,300)
setInterval(()=>{if(!document.hidden&&!sheet.open&&$('.scenery')&&!$('.hero:hover')&&!matchMedia('(prefers-reduced-motion: reduce)').matches)setSlide(slide+1)},10000)
setInterval(async()=>{
  if(loading||document.hidden||!token||!cat)return
  loading=true
  const generation=routeId
  try{
    if(page()==='lot')await refreshLot()
    else if($('#catalog')){
      const updated=await api('/catalog')
      if(generation!==routeId||!$('#catalog'))return
      const changed=JSON.stringify(updated.lots)!==JSON.stringify(cat.lots)||JSON.stringify(updated.session)!==JSON.stringify(cat.session)
      cat=updated
      if(changed){if($('.hero')){$('.facts').remove();$('.hero').outerHTML=hero()}renderGrid()}
    }
  }catch(e){if(e.status===401)token='';toast(e.message)}
  finally{loading=false}
},2200)
boot()



function settlement(s){
  if(!s)return ''
  return `<div class="statement"><strong>应结 ${money(s.net)}　·　仅核算，未打款</strong><small>成交 ${money(s.hammer)}　佣金 ${money(s.commission)}　其他费用 ${money(s.expenses)}</small><small>核算单 ${esc(s.reference)}　·　${date(s.at,true)}</small>${s.note?'<small>'+esc(s.note)+'</small>':''}</div>`
}
