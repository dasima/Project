import {icon,$,esc,num,sum,pct,pad,ymd,tm,dt,localInput,dur,colors,badge,btn,go,panel,pageHead,options,sel,field,input,table,facts,timeline,bar,complete,active,csv,spark} from './ui.js'
import {createScene} from './scene.js'
import {report} from './report.js'

const nav=[['home','料场总览','LayoutDashboard'],['tasks','作业调度','ClipboardList'],['monitor','设备监控','Monitor'],['stock','库存管理','Warehouse'],['alarms','报警中心','Bell'],['reports','统计分析','ChartColumn'],['logs','操作日志','ScrollText']]
const main=$('#main'),dialog=$('#dialog')
let s,page='',scene=null,filter={},tab='',selected='',labels=true,device='C01',lastView='',pending=false,stale=true,requestId=0,playback=null,playTimer=null,submitHandler,exportRows,exportTitle,modalRevision,dialogRefresh=null
const html=(q,v)=>{const el=$(q);if(el&&el.innerHTML!==v)el.innerHTML=v}
const crane=id=>s.cranes.find(c=>c.id===id), pile=id=>s.piles.find(p=>p.id===id), task=id=>s.tasks.find(t=>t.id===id), alarm=id=>s.alarms.find(a=>a.id===id)
const can=(...i)=>s.role===s.roles[0]||i.some(n=>s.role===s.roles[n])
const craneOptions=()=>s.cranes.map(c=>[c.id,c.name])
const pileOptions=()=>s.piles.map(p=>[p.id,`${p.id}　${p.material}`])
const materialOptions=()=>s.materials.map(m=>m.name)
const newBtn=()=>can(1)?btn('new','新建任务','Plus','primary'):''
const exportBtn=()=>btn('export','导出 CSV','Download')
const link=(a,id,v)=>btn(a,v,'','text',id)
const route=t=>`<span class="route">${esc(t.from)} ${icon('ArrowRight',14)} ${esc(t.to)}</span>`
const smallCount=v=>`<span class="count">${esc(v)}</span>`
const prog=v=>`<div class="prog">${bar(v,v>=100?'green':'blue')}<small>${num(v,0)}%</small></div>`
const tabs=(items)=>`<div class="tabs">${items.map(([k,v])=>btn('tab',v,'',k===tab?'on':'',k)).join('')}</div>`
function toast(msg,error=false){
 const d=document.createElement('div');d.className=error?'toast fail':'toast';d.textContent=msg;$('#toasts').append(d);setTimeout(()=>d.remove(),3500)
}
function showError(message){
 if(dialog.open&&$('#formError')){$('#formError').textContent=message;$('#formError').hidden=false}
 else toast(message,true)
}
function connection(ok){
 stale=!ok;$('#notice').hidden=ok;$('#notice').textContent=ok?'':`本地服务已断开。${s?'上次更新 '+dt(s.now,true)+'。':''}正在重连，恢复前无法提交操作。`
 html('#online',`<i class="dot ${ok?'green':'red'}"></i>${ok?'本地仿真':'连接中断'}`)
}
function clock(){const d=new Date();$('#clock').innerHTML=`<span>${ymd(d)}</span>${tm(d)}`}
async function refresh(force=false){
 if(pending)return
 const n=++requestId
 try{
  const res=await fetch('/api/state',{cache:'no-store',signal:AbortSignal.timeout(5500)})
  if(!res.ok)throw Error()
  const state=await res.json()
  if(n!==requestId)return
  const initial=!s,changed=initial||state.revision!==s.revision||state.role!==s.role||state.logs[0]?.id!==s.logs[0]?.id||ymd(state.now)!==ymd(s.now)
  s=state;connection(true)
  if(initial)navigate()
  else if(force||changed)render()
  else updateLive()
 }catch(err){if(n===requestId){connection(false);console.error(err)}}
}
async function send(action,fields={},done='操作已记录'){
 if(pending)return
 if(playback){showError('请退出回放后再操作。');return}
 if(stale){showError('连接已中断，请在恢复后重新确认。');return}
 pending=true;requestId++
 const button=$('#submit');if(button)button.disabled=true
 const wasModal=dialog.open
 try{
  const res=await fetch('/api/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,...fields,confirm:true,revision:wasModal?modalRevision:s.revision}),signal:AbortSignal.timeout(10000)})
  const data=await res.json()
  if(!res.ok){
   if(res.status===409&&data.error.includes('数据已更新')){dialog.close();showError(data.error+'，请重新打开后操作。')}
   else showError(data.error||'提交失败')
   return false
  }
  s=data;dialog.close();render();toast(done,fields.command==='模拟超时');return true
 }catch(err){console.error(err);showError('请求未能确认，请核对操作日志后再试。');return false}
 finally{pending=false;if(button)button.disabled=false;refresh()}
}
function modal(title,content,label,fn,danger=false){
 modalRevision=s.revision;dialogRefresh=null;submitHandler=fn
 dialog.innerHTML=`<form id="entry"><div class="modal-head"><h2 id="dialogTitle">${esc(title)}</h2>${btn('close','','X','plain','','关闭')}</div><div class="modal-body">${content}<div id="formError" class="error" role="alert" hidden></div></div>${label?`<div class="modal-foot">${btn('close','取消')}<button id="submit" class="btn ${danger?'danger':'primary'}">${esc(label)}</button></div>`:''}</form>`
 if(!dialog.open)dialog.showModal()
 dialog.scrollTop=0
}
function navigate(){
 if(!s)return
 const [p,key]=location.hash.slice(1).split('/')
 page=nav.some(([k])=>p===k)?p:'home'
 filter={};tab=({tasks:'open',stock:'piles',alarms:'active',reports:'week'})[page]||''
 if(page==='monitor'&&crane(key))device=key
 if(page==='stock'&&key==='ledger')tab='ledger'
 if(page==='home'){labels=true;selected=pile(key)||crane(key)?key:''}
 dialog.close();stopReplay();teardown();render();scrollTo(0,0)
}
function teardown(){scene?.destroy();scene=null;lastView=''}
function header(){
 html('#nav',nav.slice(0,6).map(([k,v,i])=>`<a href="#${k}" class="${page===k?'on':''}" ${page===k?'aria-current="page"':''}>${icon(i,17)}${v}${k==='alarms'&&s.alarms.some(active)?`<b>${s.alarms.filter(active).length}</b>`:''}</a>`).join(''))
 html('#profile',`<span class="avatar">${esc(s.user?.slice(-2))}</span><span>${esc(s.role)}</span>${icon('ChevronDown',14)}`)
 document.title=nav.find(([k])=>k===page)[1]+' · 抓斗天车自动化系统'
}
function render(){
 header()
 if(page==='home'){home();return}
 if(page==='monitor'){monitor();return}
 if(scene)teardown()
 const focused=document.activeElement,inside=main.contains(focused),old=inside?focused.name:'',pos=inside?focused.selectionStart:null
 const sc=$('.tablewrap')?.scrollLeft||0
 main.innerHTML=({tasks:taskPage,stock:stockPage,alarms:alarmsPage,logs:logsPage,reports:reportPage})[page]()
 if($('.tablewrap'))$('.tablewrap').scrollLeft=sc
 if(old){const f=$(`[name="${old}"]`,main);f?.focus({preventScroll:true});if(pos!=null)f?.setSelectionRange(pos,pos)}
}
function metrics(){
 const today=ymd(s.now),days=Array.from({length:7},(_,i)=>ymd(+new Date(today+'T12:00')+(i-6)*86400000))
 const done=s.tasks.filter(t=>t.status==='已完成')
 const total=sum(s.piles,p=>p.stock),online=s.cranes.filter(c=>c.online).length,open=s.alarms.filter(active)
 const trend=days.map(day=>sum(done.filter(t=>ymd(t.endedAt)===day),t=>t.actual))
 const levels=days.map(day=>total-sum(s.ledger.filter(r=>ymd(r.time)>day),r=>r.delta))
 const ring=(a,b,c)=>`<div class="ring ${c}" style="--value:${pct(a,b)}%"><span>${num(pct(a,b),0)}%</span></div>`
 const todayTasks=s.tasks.filter(t=>ymd(t.createdAt)===today),todayDone=todayTasks.filter(t=>t.status==='已完成')
 const data=[
 ['库存总量','Layers','blue',num(total),'吨',spark(levels,'blue'),'stock','近七日库存结余'],
 ['今日作业量','Weight','green',num(trend[6]),'吨',spark(trend,'green','bar'),'reports','近七日完成重量，每列代表一天'],
 ['今日完成任务','ClipboardCheck','purple',todayDone.length,`/ ${todayTasks.length} 项`,ring(todayDone.length,todayTasks.length,'purple'),'tasks','按今日创建的任务统计'],
 ['在线天车','Radio','cyan',online,`/ ${s.cranes.length} 台`,ring(online,s.cranes.length,'cyan'),'monitor','通信在线率'],
 ['活动报警','BellRing','orange',open.length,'条',`<div class="severities"><span><i class="dot red"></i>紧急 ${open.filter(a=>a.level==='紧急').length}</span><span><i class="dot orange"></i>重要 ${open.filter(a=>a.level==='重要').length}</span></div>`,'alarms',`待确认 ${open.filter(a=>a.status==='待确认').length} 条`]]
 return data.map(([t,i,c,v,u,visual,href,tip])=>`<a href="#${href}" class="metric" title="${tip}"><div><div class="metric-label"><span class="${c}">${icon(i,17)}</span>${t}</div><div class="value">${v}<small>${u}</small></div></div>${visual}</a>`).join('')
}
function sceneBody(){
 return `<div id="stage"><div id="yard"></div><div id="sceneTop"><span class="live"><i class="dot green"></i>实时仿真</span></div><div id="replay"></div><div class="stage-controls"><span>${icon('Mouse',15)} 拖动旋转　滚轮缩放　右键平移</span><div class="row">${btn('labels','','Tags','glass','','隐藏或显示标签')}${btn('view','','Box','glass','home','默认视角')}${btn('view','','ScanLine','glass','top','俯视')}${btn('view','','PanelTop','glass','side','侧视')}${btn('zoom','','Minus','glass','0.82','缩小')}${btn('zoom','','Plus','glass','1.22','放大')}${btn('expand','','Maximize','glass','','切换全屏')}</div></div></div>`
}
function home(){
 if(lastView!=='home'){
  teardown();lastView='home'
  main.innerHTML=`<div class="metrics" id="metrics"></div><div class="hero">${panel('Box','三维料场',sceneBody(),`<div id="focusSelect"></div>${btn('history','历史回放','History','compact')}`,'scene-panel')}<aside>${panel('Activity','天车状态','<div id="equipment"></div>',go('monitor','设备监控'),'eq-panel')}${panel('Bell','实时报警','<div id="alerts"></div>',go('alarms'),'alert-panel')}</aside></div><div id="queue"></div>`
  scene=createScene($('#yard'),{onSelect:id=>{if(playback){toast('回放中，仅展示历史快照');return}selected=id;$('[name="focus"]').value=id;drawScene();crane(id)?deviceDetails(id):pileDetails(id)}})
  if(selected)requestAnimationFrame(()=>scene?.focus(selected))
 }
 html('#focusSelect',sel('focus',['A区','B区',...craneOptions(),...pileOptions()],selected,'全部对象'))
 html('#metrics',metrics());html('#alerts',alarmPreview())
 html('#queue',panel('ListChecks',`作业队列 ${smallCount(s.tasks.filter(t=>!complete(t)).length)}`,`<div id="taskTable"></div>`,newBtn()+go('tasks','全部任务'),'queue'))
 updateLive()
}
function alarmPreview(){
 const rows=s.alarms.filter(active).slice(0,3)
 return rows.map(a=>`<button class="alarm-line" data-act="alarm" data-id="${a.id}">${badge(a.level)}<span>${esc(a.title)}<small>${esc(origin(a))}　${esc(a.status)}</small></span><time>${tm(a.time)}</time></button>`).join('')||'<div class="empty">暂无活动报警</div>'
}
function equipment(){
 return s.cranes.map(c=>{
  const t=task(c.taskId)
  return `<button class="machine" data-act="crane" data-id="${c.id}"><div class="machine-top"><strong><span class="eqmark">${icon('CableCar',17)}</span>${esc(c.name)}</strong>${badge(c.status)}<span>${esc(c.mode)}模式</span>${icon('ChevronRight',15)}</div><div class="machine-bottom">${t?`<span>${esc(t.material)}${esc(t.type)}　${route(t)}</span>${prog(c.progress)}`:`<span>${esc(c.fault||'暂无作业任务')}</span><span>额定载荷　${num(c.capacity)} t</span>`}</div></button>`
 }).join('')
}
function drawScene(){
 if(!scene)return
 const frame=playback?playback.frames[playback.index]:s
 const piles=frame.piles.map(p=>({...p,warning:p.warning||(!playback&&s.alarms.some(a=>active(a)&&a.pileId===p.id)?'报警':'')}))
 scene.update({piles,cranes:frame.cranes,selected:page==='monitor'?device:selected,labels:page==='home'?labels:false,filter:page==='home'?selected:'',interactive:!playback})
}
function updateLive(){
 if(page==='home'){
  if(!playback)drawScene()
  html('#equipment',equipment())
  html('#taskTable',taskTable(s.tasks.filter(t=>!complete(t)).slice(0,5),true))
 }else if(page==='monitor')monitorLive()
 else if(page==='reports'&&!dialog.open&&!main.contains(document.activeElement)&&!$('.rp-method[open]')&&!$('.rp-slot:hover')&&Date.parse(s.now)-lastReportTime>30000){render()}
 else if(page==='tasks'&&!dialog.open&&!main.contains(document.activeElement)){
  const rows=taskRows();html('#taskList',taskTable(rows))
 }
 if(dialog.open&&dialogRefresh)dialogRefresh()
}
function stopReplay(){
 clearInterval(playTimer);playTimer=null;playback=null
 if($('#replay')){$('.hero').classList.remove('reviewing');$('#queue').inert=false;$('.hero aside').inert=false;$('#replay').innerHTML='';$('#sceneTop').hidden=false;$('.stage-controls').hidden=false}
}
function replayBar(){
 const {frames,index}=playback
 html('#replay',`<div class="replay-ui">${btn('play','',''+(playTimer?'Pause':'Play'),'glass','','播放或暂停回放')}<span>历史快照　${dt(frames[index].time)}${index>0&&Date.parse(frames[index].time)-Date.parse(frames[index-1].time)>60000?'　采样中断超过 1 分钟':''}</span><input type="range" name="seek" aria-label="历史快照" min="0" max="${frames.length-1}" value="${index}">${btn('live','返回实时','','compact')}</div>`)
 drawScene()
}
function step(){
 if(!playback)return
 if(playback.index<playback.frames.length-1)playback.index++
 if(playback.index===playback.frames.length-1){clearInterval(playTimer);playTimer=null}
 replayBar()
}

const filterSel=(name,opts,all)=>sel(name,opts,filter[name],all)
const dateFilters=()=>`<div class="dates">${input('since',filter.since,'date','aria-label="开始日期"')}<span>至</span>${input('until',filter.until,'date','aria-label="结束日期"')}</div>`
const search=hint=>`<label class="search">${icon('Search',16)}${input('q',filter.q,'search',`placeholder="${hint}" aria-label="${hint}"`)}</label>`
const filters=items=>`<div class="filters">${items}${btn('reset','重置','RotateCcw','subtle')}</div>`
const match=(v,k)=>!filter[k]||filter[k]===v
const contains=(...v)=>!filter.q||v.join(' ').toLowerCase().includes(filter.q.trim().toLowerCase())
const dateMatch=v=>(!filter.since||ymd(v)>=filter.since)&&(!filter.until||ymd(v)<=filter.until)
const inRange=()=>filter.since&&filter.until&&filter.since>filter.until
const taskOps={'排队中':[['dispatch','派发'],['edit','编辑'],['cancel','取消任务']],'已派发':[['accept','接收'],['cancel','取消任务'],['abort','异常结束']],'已接收':[['start','开始作业'],['cancel','取消任务'],['abort','异常结束']],'执行中':[['pause','暂停'],['complete','计量完成'],['abort','异常结束']],'已暂停':[['resume','恢复'],['abort','异常结束'],['cancel','取消任务']]}
function taskActions(t,brief=false){
 let actions=(taskOps[t.status]||[]).filter(([a])=>['dispatch','cancel','edit'].includes(a)?can(1):can(1,2))
 if(brief)actions=actions.slice(0,1)
 return actions.map(([a,v])=>btn(a,v,'',brief?'text':a==='abort'?'warn':a===actions[0][0]?'primary':'',t.id)).join('')
}
function taskRows(){
 return s.tasks.filter(t=>(tab==='all'||(tab==='open'?!complete(t):complete(t)))&&match(t.status,'status')&&match(t.craneId,'craneId')&&match(t.type,'type')&&dateMatch(t.createdAt)&&contains(t.id,t.material,t.from,t.to))
}
function taskTable(rows,brief=false){
 const cols=['任务编号','任务类型','物料','来源 → 目标','计划量 (t)','执行天车','优先级','任务状态','完成进度','计划时间','操作']
 if(!brief)cols.splice(1,0,'队列')
 return table(cols,rows.map(t=>{
  const r=[link('task',t.id,t.id),esc(t.type),esc(t.material),route(t),num(t.quantity),esc(crane(t.craneId)?.name||'待分配'),badge(t.priority),badge(t.status),prog(t.progress),dt(t.planAt).slice(0,-3),`<div class="row">${taskActions(t,true)}${link('task',t.id,'详情')}</div>`]
  if(!brief)r.splice(1,0,t.status==='排队中'&&can(1)?`<div class="row gap0">${btn('up','','ArrowUp','plain tiny',t.id,'上移')}${btn('down','','ArrowDown','plain tiny',t.id,'下移')}</div>`:'—')
  return r
 }),inRange()?'开始日期需早于或等于结束日期':'无匹配任务')
}
function taskPage(){
 const rows=taskRows()
 exportTitle='作业任务';exportRows=[['任务编号','类型','来源','目标','物料','计划量(t)','实绩(t)','天车','优先级','状态','创建时间','计划时间','完成或结束时间','原因'],...rows.map(t=>[t.id,t.type,t.from,t.to,t.material,t.quantity,t.actual,t.craneId,t.priority,t.status,dt(t.createdAt,true),dt(t.planAt,true),dt(t.endedAt,true),t.reason])]
 return pageHead('作业调度',`未结束 ${s.tasks.filter(t=>!complete(t)).length} 项，按创建日期筛选。点击任务编号查看流程和执行记录。`,exportBtn()+newBtn())+
 `<section class="panel">${tabs([['open','进行中与排队'],['end','历史任务'],['all','全部任务']])}
 ${filters(search('任务编号、物料或料堆')+filterSel('type',['取料','转运','落料','归堆'],'全部类型')+filterSel('status',[...Object.keys(taskOps),'已完成','异常结束','已取消'],'全部状态')+filterSel('craneId',craneOptions(),'全部天车')+dateFilters())}<div id="taskList">${taskTable(rows)}</div></section>`
}
function formTask(id){
 const t=task(id),from=t?.from||'A3'
 modal(t?`编辑任务 ${id}`:'新建任务',`<div class="formgrid">${field('作业类型',sel('type',['取料','转运','落料','归堆'],t?.type||'转运'))}${field('优先级',sel('priority',['高','中','低'],t?.priority||'中'))}${field('来源料堆',sel('from',pileOptions(),from))}${field('目标料堆',sel('to',[],null))}${field('物料',input('material',pile(from).material,'text','readonly'))}${field('计划量 (t)',input('quantity',t?.quantity??'','number','min="0.001" step="0.001" required placeholder="输入正数"'))}${field('计划时间',input('planAt',localInput(t?.planAt||s.now),'datetime-local'),true)}</div><div class="tip" id="stockTip"></div>`,t?'保存修改':'加入队列',v=>send(t?'editTask':'createTask',{...v,...(t?{id}:{}),quantity:+v.quantity,planAt:new Date(v.planAt).toISOString()},t?'任务已更新':'任务已加入队列'))
 const form=$('#entry'),f=form.elements
 function update(){
  const p=pile(f.from.value)
  f.material.value=p.material;f.to.innerHTML=options(pileOptions().filter(([v])=>v!==p.id&&pile(v).material===p.material),t?.to)
  const target=pile(f.to.value)
  $('#stockTip').textContent=target?`来源库存 ${num(p.stock)} t，目标剩余容量 ${num(target.capacity-target.stock)} t。各类仿真任务均在同物料料堆之间划转，完成计量后入账。`:'没有相同物料的目标料堆。'
  $('#submit').disabled=!target
 }
 update();f.from.onchange=update
}
function taskDetails(id){
 const t=task(id)
 modal(`任务详情　${id}`,facts([['状态',badge(t.status)],['作业',`${esc(t.material)}${esc(t.type)}`],['料堆',route(t)],['执行设备',esc(crane(t.craneId)?.name||'待分配')],['计划量',num(t.quantity)+' t'],['确认实绩',t.status==='已完成'?num(t.actual)+' t':'—'],['计划时间',dt(t.planAt,true)],['作业时长',dur(t.runSeconds)],['创建时间',dt(t.createdAt,true)],['排队时长',dur(t.waitSeconds)]])+`<div class="actionrow">${taskActions(t)}</div>${t.reason?`<p>${esc(t.reason)}</p>`:''}<h3>流转记录</h3>${timeline(t.history)}`)
}
function taskChange(action,id){
 const t=task(id),title=taskOps[t.status]?.find(([k])=>k===action)?.[1]
 if(!title){toast('任务状态已变化，请重新查看。',true);return}
 let extra=''
 if(action==='dispatch'){
  extra=`<h3>匹配建议</h3>${t.recommendations.map((r,i)=>`<label class="recommendation ${r.ok?'':'blocked'}"><input type="radio" required name="craneId" value="${r.craneId}" ${r.ok?(i===t.recommendations.findIndex(v=>v.ok)?'checked':''):'disabled'}><span><strong>${esc(crane(r.craneId).name)}</strong><small>${esc(r.reason)}</small></span>${badge(r.ok?'可派发':'受限',r.ok?'green':'orange')}</label>`).join('')}`
 }else if(action==='complete'){
  extra=field('人工确认实际重量 (t)',input('actual',t.quantity,'number','min=".001" step=".001" required'))+`<div class="tip">确认后将从 ${esc(t.from)} 扣减并向 ${esc(t.to)} 增加实际重量。任务结束后不可重复记账。</div>`
 }else if(['cancel','abort'].includes(action))extra=field('结束原因',input('reason','','text','maxlength="100" required'))
 else extra=`<div class="tip">确认${title}此仿真任务？操作人、时间及执行结果将写入日志。</div>`
 modal(`${title}　${id}`,facts([['作业',`${esc(t.material)}${t.type}`],['路径',route(t)],['计划量',num(t.quantity)+' t'],['当前状态',badge(t.status)]])+extra,'确认'+title,v=>send(action,{id,...v,...(v.actual?{actual:+v.actual}:{})},`${title}已记录`),['abort','cancel'].includes(action))
 if(action==='dispatch'&&!t.recommendations.some(r=>r.ok))$('#submit').disabled=true
}

function origin(a){return [crane(a.craneId)?.name,a.pileId?`${a.area} ${a.pileId}`:''].filter(Boolean).join(' / ')||a.category}
function pileDetails(id){
 const p=pile(id),events=s.ledger.filter(r=>r.pileId===id).slice(0,4)
 modal(`${p.id}　${p.name}`,facts([['所属区域',esc(p.area)],['物料',esc(p.material)],['当前库存',num(p.stock)+' t'],['容量',num(p.capacity)+' t'],['容量占比',pct(p.stock,p.capacity)+'%'],['库存上下限',`${num(p.min)} – ${num(p.max)} t`],['作业状态',badge(p.enabled?'启用':'停用')],['库存状态',badge(p.warning||'正常',p.warning?'orange':'green')],['更新时间',dt(p.updatedAt,true)]])+`<div class="actionrow">${can(1)?btn('move','库存变动','ArrowLeftRight','primary',p.id):''}${can()?btn('savePile','编辑料堆','Pencil','',p.id):''}<a class="btn" href="#home/${p.id}" data-dismiss>场景定位</a></div><h3>最近变动</h3>${table(['时间','类型','变动 (t)','结存 (t)'],events.map(r=>[dt(r.time),r.type,signed(r.delta),num(r.after)]))}`)
}
const signed=n=>`<span class="${n>=0?'green':'orange'}">${n>0?'+':''}${num(n)}</span>`
const enabled=v=>sel('enabled',[['true','启用'],['false','停用']],String(v))
function stockPage(){
 const piles=s.piles.filter(p=>match(p.material,'material')&&match(p.area,'area')&&match(p.id,'pileId'))
 const ledger=s.ledger.filter(r=>match(r.material,'material')&&match(r.pileId,'pileId')&&match(pile(r.pileId)?.area,'area')&&match(r.type,'type')&&dateMatch(r.time)&&contains(r.taskId,r.user,r.note))
 const ledgerTab=tab==='ledger',mat=tab==='materials'
 const rowsMat=s.materials.filter(m=>contains(m.id,m.name,m.spec))
 const conditions=mat?search('编码、名称或规格'):filterSel('area',['A区','B区'],'全部区域')+filterSel('pileId',pileOptions(),'全部料堆')+filterSel('material',materialOptions(),'全部物料')+(ledgerTab?filterSel('type',['入库','出库','转堆','盘点','调整'],'全部类型')+dateFilters()+search('任务、经办人或说明'):'')
 let content
 if(ledgerTab){
  exportTitle='库存台账'
  exportRows=[['流水号','时间','类型','区域','料堆','物料','变动前(t)','变动(t)','变动后(t)','关联任务','经办人','说明','关联组'],...ledger.map(r=>[r.id,dt(r.time,true),r.type,pile(r.pileId)?.area,r.pileId,r.material,r.before,r.delta,r.after,r.taskId,r.user,r.note,r.groupId||r.taskId])]
  content=table(['时间','类型','区域 / 料堆','物料','变动前 (t)','变动 (t)','结存 (t)','关联任务','经办人','说明'],ledger.map(r=>[dt(r.time,true),badge(r.type,'blue'),link('pile',r.pileId,pile(r.pileId)?.area+' / '+r.pileId),esc(r.material),num(r.before),signed(r.delta),num(r.after),r.taskId?link('task',r.taskId,r.taskId):'—',esc(r.user),`<span class="wrap">${esc(r.note)}</span>`]))
 }else if(mat){
  exportTitle='物料档案'
  exportRows=[['物料编码','物料名称','规格','计量单位','启用'],...rowsMat.map(m=>[m.id,m.name,m.spec,m.unit,m.enabled?'是':'否'])]
  content=table(['物料编码','物料名称','规格 / 品种','计量单位','关联料堆','状态','操作'],rowsMat.map(m=>[esc(m.id),esc(m.name),esc(m.spec),m.unit,s.piles.filter(p=>p.material===m.name).map(p=>p.id).join('、')||'—',badge(m.enabled?'启用':'停用'),can()?link('saveMaterial',m.id,'编辑'):'只读']))
 }else{
  exportTitle='库存余额'
  exportRows=[['区域','编码','料堆','物料','库存(t)','容量(t)','下限(t)','上限(t)','更新时间','库存状态','可作业'],...piles.map(p=>[p.area,p.id,p.name,p.material,p.stock,p.capacity,p.min,p.max,dt(p.updatedAt,true),p.warning||'正常',p.enabled?'是':'否'])]
  content=`<div class="piles">${piles.map(p=>`<article class="pile"><div class="spread"><strong><span class="code">${p.id}</span>${esc(p.name)}</strong>${badge(!p.enabled?'停用':p.warning||'正常',!p.enabled?'muted':p.warning?'orange':'green')}</div><div class="spread amount"><div>${num(p.stock)} <small>/ ${num(p.capacity)} t</small></div><span>${esc(p.material)}　${pct(p.stock,p.capacity)}%</span></div>${bar(pct(p.stock,p.capacity),p.warning?'orange':'blue')}<div class="spread hints"><span>下限 ${num(p.min)} t</span><span>上限 ${num(p.max)} t</span></div><div class="spread pileFoot"><small>${dt(p.updatedAt)} 更新</small><div class="row">${can(1)?link('move',p.id,'变动'):''}${link('pile',p.id,'详情')}</div></div></article>`).join('')||'<div class="empty">无匹配料堆</div>'}</div>`
 }
 return pageHead('库存管理',`全场 ${s.piles.length} 个料堆，合计 ${num(sum(s.piles,p=>p.stock))} t，${s.piles.filter(p=>p.warning).length} 处库存越限。`,exportBtn()+(mat?(can()?btn('saveMaterial','新增物料','Plus','primary'):''):(can(1)?btn('move','库存变动','ArrowLeftRight','primary'):'')))+`<section class="panel">${tabs([['piles','料堆库存'],['ledger','变动台账'],['materials','物料档案']])}${filters(conditions)}${content}</section>`
}
function moveStock(id){
 modal('库存变动',`<div class="formgrid">${field('变动类型',sel('type',['入库','出库','转堆','盘点','调整'],'入库'))}${field('料堆',sel('pileId',pileOptions(),id||'B2'))}<div id="destination" class="wide"></div><div id="qty" class="wide"></div>${field('变动说明',input('note','','text','maxlength="180" required placeholder="填写单据号或变动原因"'),true)}</div><div class="tip" id="balance"></div>`,'确认入账',v=>send('stock',{...v,quantity:+v.quantity},'已写入库存台账'))
 const f=$('#entry').elements
 function update(){
  const p=pile(f.pileId.value),type=f.type.value
  $('#destination').hidden=type!=='转堆'
  $('#destination').innerHTML=type==='转堆'?field('转入料堆',sel('to',pileOptions().filter(([k])=>k!==p.id&&pile(k).material===p.material),null,null,'required')):''
  $('#qty').innerHTML=field(type==='调整'?'调整差量 (t)，负数代表扣减':type==='盘点'?'实盘总重量 (t)':'变动重量 (t)',input('quantity','','number',`required step=".001" ${type==='调整'?'':type==='盘点'?'min="0"':'min=".001"'}`))
  const tip=()=>{
   const q=+f.quantity.value,after=type==='盘点'?q:p.stock+(['出库','转堆'].includes(type)?-q:q)
   $('#balance').textContent=`${p.id} 现存 ${num(p.stock)} t，容量 ${num(p.capacity)} t。${f.quantity.value?`入账后预计 ${num(after)} t。`:''}${type==='转堆'&&f.to.value?`目标结存预计 ${num(pile(f.to.value).stock+q)} t。`:''}`
  }
  f.quantity.oninput=tip;tip()
 }
 f.type.onchange=update;f.pileId.onchange=update;update()
}
function editData(action,id){
 const p=action==='savePile'?pile(id):null,m=s.materials.find(m=>m.id===id)
 const fields=p?field('名称',input('name',p.name))+field('物料归属',sel('material',s.materials.filter(m=>m.enabled).map(m=>m.name),p.material))+['capacity','min','max'].map((k,i)=>field(['容量 (t)','库存下限 (t)','库存上限 (t)'][i],input(k,p[k],'number','min="0" step=".001" required'))).join(''):field('物料编码',input('id',m?.id,'text',m?'readonly':'required maxlength="24" pattern="[A-Za-z0-9][A-Za-z0-9_\\-]*"'))+field('物料名称',input('name',m?.name))+field('规格 / 品种',input('spec',m?.spec))
 modal(p?`编辑料堆 ${id}`:m?'编辑物料':'新增物料',`<div class="formgrid">${fields}${field('使用状态',enabled(p?.enabled??m?.enabled??true))}</div><div class="tip">${p?'清空库存后才能变更物料归属。停用料堆将禁止新任务。':'统一按吨计量。引用中的物料不能改名或停用。'}</div>`,'确认保存',v=>{
  if(!p&&!m&&s.materials.some(a=>a.id===v.id)){showError('物料编码已存在。');return}
  send(action,{...v,...(p?{id,capacity:+v.capacity,min:+v.min,max:+v.max}:{}),enabled:v.enabled==='true'},'已保存基础数据')
 })
}
function alarmsPage(){
 const rows=s.alarms.filter(a=>(tab==='all'||(tab==='active'?active(a):!active(a)))&&match(a.status,'status')&&match(a.level,'level')&&match(a.area,'area')&&match(a.craneId,'craneId')&&dateMatch(a.time)&&contains(a.title,a.assignee,a.category,a.pileId))
 exportTitle='报警记录';exportRows=[['报警编号','名称','分类','等级','发生时间','设备','区域','料堆','状态','经办人','影响','建议','确认时间','关闭时间','处理过程'],...rows.map(a=>[a.id,a.title,a.category,a.level,dt(a.time,true),a.craneId,a.area,a.pileId,a.status,a.assignee,a.impact,a.advice,dt(a.ackAt,true),dt(a.closedAt,true),a.history.map(r=>`${dt(r.time,true)} ${r.user} ${r.text}`).join('\n')])]
 return pageHead('报警中心',`${s.alarms.filter(a=>a.status==='待确认').length} 条待确认，${s.alarms.filter(a=>a.status==='处理中').length} 条处理中。选择报警查看影响范围与处置记录。`,exportBtn())+`<section class="panel">${tabs([['active','活动报警'],['past','复归与关闭'],['all','全部记录']])}${filters(search('报警、料堆或经办人')+filterSel('level',['提示','一般','重要','紧急'],'全部等级')+filterSel('craneId',craneOptions(),'全部设备')+filterSel('area',['A区','B区'],'全部区域')+filterSel('status',['待确认','处理中','已复归','已关闭'],'全部状态')+dateFilters())}${table(['等级','报警名称','类别','来源','发生时间','状态','经办人','操作'],rows.map(a=>[badge(a.level),link('alarm',a.id,a.title),esc(a.category),esc(origin(a)),dt(a.time,true),badge(a.status),esc(a.assignee||'—'),link('alarm',a.id,a.status==='已关闭'||!can(1,2,3)?'详情':'查看与处置')]))}</section>`
}
function alarmDetail(id){
 const a=alarm(id),enabled=can(1,2,3)&&a.status!=='已关闭'
 const next=({'待确认':'确认','处理中':'复归','已复归':'关闭'})[a.status]
 modal(a.title,facts([['等级',badge(a.level)],['处理状态',badge(a.status)],['来源',esc(origin(a))],['经办人',esc(a.assignee||'待指派')],['发生时间',dt(a.time,true)],['类型',esc(a.category)],['持续时长',dur((Date.parse(a.resetAt||a.closedAt||s.now)-Date.parse(a.time))/1000)],['首次确认',dt(a.ackAt,true)]])+`<div class="tip">影响范围　${esc(a.impact)}<br>处置建议　${esc(a.advice)}</div>${enabled?`<div class="formgrid">${field('处理动作',sel('op',[next,'转派','备注'],next))}<div id="assignee"></div>${field('处理备注',input('note','','text','maxlength="180" placeholder="补充处理情况"'),true)}</div>`:''}<h3>处理过程</h3>${timeline(a.history)}`,enabled?'提交处理':'',async v=>{
  if(await send('alarm',{id,...v},'报警处理已记录')&&v.op==='复归')alarmDetail(id)
 })
 if(enabled){
  const f=$('#entry').elements
  f.op.onchange=()=>{$('#assignee').innerHTML=f.op.value==='转派'?field('接收人',input('assignee','','text','maxlength="30" required')):'';f.note.required=f.op.value==='备注'}
 }
}
function logsPage(){
 const rows=s.logs.filter(l=>dateMatch(l.time)&&match(l.role,'role')&&match(l.result,'result')&&contains(l.user,l.action,l.target,l.detail))
 const cols=['操作时间','操作人','角色','操作','目标','结果','详情']
 exportTitle='操作日志';exportRows=[cols,...rows.map(l=>[dt(l.time,true),l.user,l.role,l.action,l.target,l.result,l.detail])]
 return pageHead('操作日志',`共 ${rows.length} 条记录，按操作时间倒序显示。`,exportBtn()+go('home','返回总览'))+`<section class="panel">${filters(search('操作人、目标或内容')+filterSel('role',s.roles,'全部角色')+filterSel('result',['成功','拒绝','超时'],'全部结果')+dateFilters())}${table(cols,rows.map(l=>[dt(l.time,true),esc(l.user),esc(l.role),esc(l.action),esc(l.target),badge(l.result),`<span class="wrap">${esc(l.detail)}</span>`]))}</section>`
}

function deviceFacts(c){
 return facts([['运行状态',badge(c.status)],['操作权',esc(c.owner)],['运行模式',esc(c.mode)],['额定载荷',num(c.capacity)+' t'],['当前称重',num(c.load)+' t'],['速度',num(c.speed)+' m/s'],['运行方向',esc(c.direction)],['抓斗状态',esc(c.grab)],['桥架位置 X',pct(c.x,1)+'%'],['小车位置 Z',pct(c.z,1)+'%']])
}
function deviceDetails(id){
 const c=crane(id)
 modal(c.name,`<div id="craneFacts">${deviceFacts(c)}</div><div class="tip">X、Z 采用轨道行程百分比。${c.taskId?'关联任务 '+esc(c.taskId):'当前无关联任务。'}</div><div class="actionrow">${c.taskId?link('task',c.taskId,'查看任务'):''}<a data-dismiss href="#monitor/${id}" class="btn primary">${icon('Monitor')}设备监控</a></div>`)
 dialogRefresh=()=>html('#craneFacts',deviceFacts(crane(id)))
}
function monitor(){
 const c=crane(device)
 if(lastView!==`monitor${device}`){
  teardown();lastView=`monitor${device}`
  main.innerHTML=pageHead('设备监控','本地仿真画面，所有指令仅改变演示数据。现场视频和安全回路未接入。',`<div class="switch">${s.cranes.map(c=>btn('device',c.name,'',device===c.id?'on':'',c.id)).join('')}</div>`)+
  `<div class="monitor-grid">${panel('Video',esc(c.camera),`<div id="camera"><div id="feed"></div><div id="blackout" hidden></div><span class="stamp">仿真镜头　<time id="frameTime"></time></span></div><div id="telemetry"></div>`,btn('camera','跟随视角','LocateFixed','compact'),'camera-panel')}${panel('Gauge',esc(c.name),'<div class="devicebox" id="devicebox"></div>',go('logs','操作日志'))}</div><div id="related"></div>`
  scene=createScene($('#feed'),{monitor:true,onSelect:()=>{}})
  drawScene();scene.view('camera')
 }
 monitorLive()
}
function monitorLive(){
 const c=crane(device),t=task(c.taskId)
 drawScene();html('#frameTime',dt(s.now,true))
 $('#blackout').hidden=c.video&&c.online;$('#blackout').textContent=c.online?'视频中断':'仿真设备通信中断'
 const checks=[['驱动',c.drive],['限位',!c.limit],['称重',c.weighing],['定位',c.positioning],['通信',c.online],['视频',c.video],['互锁',!c.locked]]
 html('#telemetry',checks.map(([k,v])=>`<span><i class="dot ${v?'green':'red'}"></i>${k}${v?'正常':'异常'}</span>`).join(''))
 const cmd=(text,style='',label=text)=>btn('cmd',label,'',style,text)
 html('#devicebox',deviceFacts(c)+`<div class="current">${t?`<div class="spread">${link('task',t.id,t.id)} ${esc(t.material)}${t.type} ${route(t)} ${badge(t.status)}</div>${prog(t.progress)}<div class="row">${taskActions(t,true)}${link('task',t.id,'任务详情')}</div>`:'当前无关联任务'}</div>
 <div class="actionrow">${can(2)?cmd(c.owner==='远程'?'交回':'接管','primary',c.owner==='远程'?'交回现场':'远程接管')+cmd('切换模式')+(c.status!=='急停'?cmd('急停','danger','仿真急停'):''):''}${can(2,3)&&c.status==='急停'?cmd('复位','warn','仿真复位'):''}</div>
 ${can(2,3)?`<h3>异常演练与检修</h3><div class="row wrapline">${can(3)?(c.fault?cmd('排除故障'):cmd('模拟故障'))+cmd(c.status==='检修'?'结束检修':'检修'):''}${can(2)?cmd('模拟超时'):''}</div>`:'<p class="sub">当前角色可查看设备状态。</p>'}`)
 const rows=s.alarms.filter(a=>a.craneId===c.id).slice(0,5)
 html('#related',panel('Bell','关联报警',table(['等级','名称','发生时间','影响范围','状态','操作'],rows.map(a=>[badge(a.level),esc(a.title),dt(a.time,true),esc(a.impact),badge(a.status),link('alarm',a.id,'详情')])),go('alarms')))
}
function command(cmd){
 const c=crane(device)
 const note={急停:'暂停关联作业并触发紧急报警。此按钮无法停止真实设备。',复位:'解除仿真急停后，作业仍需手动恢复。',交回:'交回现场操作权并暂停正在执行的作业。',接管:'模拟现场许可后，操作权将转移至远程。',模拟故障:'模拟故障会触发报警、阻止派发并暂停当前作业。',排除故障:'清除故障后仍需人工复归报警和恢复任务。',模拟超时:'模拟无反馈的控制请求，暂停当前作业并记录超时，不会重试。',检修:'进入检修状态后无法接受调度。',结束检修:'确认模拟检修工作完成，设备将恢复空闲。',切换模式:'切换至现场将交回操作权，其他模式要求远程持有操作权。'}[cmd]
 const extra=cmd==='切换模式'?field('目标模式',sel('mode',['现场','远程','半自动','自动'].filter(m=>m!==c.mode))):cmd==='模拟故障'?field('模拟异常',sel('fault',['通信中断','限位触发','称重异常','视频中断','定位异常','驱动故障','设备互锁'])):''
 modal(`${c.name}　${cmd}`,facts([['操作人',esc(s.user)],['当前模式',esc(c.mode)],['设备状态',badge(c.status)],['关联任务',esc(c.taskId||'无')]])+extra+`<div class="tip">${note}</div>`,'确认'+cmd,v=>send('control',{id:c.id,command:cmd,...v},cmd==='模拟超时'?'仿真指令已超时并中止':`仿真${cmd}已执行`),['急停','模拟故障','模拟超时'].includes(cmd))
}
let lastReportTime=0
function reportPage(){
 lastReportTime=Date.parse(s.now)
 const now=new Date(s.now),start=new Date(now)
 if(tab==='week')start.setDate(start.getDate()-((start.getDay()+6)%7))
 if(tab==='month')start.setDate(1)
 const since=tab==='custom'?filter.since||ymd(start):ymd(start),until=tab==='custom'?filter.until||ymd(now):ymd(now)
 const bad=since>until
 const out=bad?{html:'<div class="empty">请核对起止日期，结束日期不能早于开始日期。</div>',rows:[]}:report(s,{...filter,since,until})
 exportTitle='生产统计';exportRows=out.rows
 return pageHead('统计分析',`${since} 至 ${until}　按本地自然日统计`,bad?'':exportBtn())+`<section class="panel report-filter">${tabs([['day','今日'],['week','本周'],['month','本月'],['custom','自定义']])}${filters((tab==='custom'?dateFilters():'')+filterSel('craneId',craneOptions(),'全部设备')+filterSel('area',['A区','B区'],'全部区域')+filterSel('material',materialOptions(),'全部物料'))}</section>${out.html}`
}
function profile(){
 modal('仿真身份与日志',`<p class="sub">当前身份为 ${esc(s.user)}。切换身份可体验不同权限，选择结果仅对当前浏览器会话生效。</p><div class="role-options">${s.roles.map((role,i)=>`<label><input type="radio" name="role" value="${role}" ${role===s.role?'checked':''}><span><strong>${role}</strong><small>${['全部演示操作与主数据维护','调度任务、处理报警与库存记账','设备操作、执行任务及报警处置','故障演练、检修及报警处置','查看各模块与导出报表'][i]}</small></span></label>`).join('')}</div><a class="more" data-dismiss href="#logs">${icon('ScrollText')} 查看操作日志 ${icon('ChevronRight',14)}</a>`,'切换身份',v=>send('role',v,'已切换到'+v.role))
}
function click(e){
 if(e.target.closest('[data-dismiss]'))dialog.close()
 const b=e.target.closest('[data-act]');if(!b||b.disabled||!s)return
 const {act:a,id}=b.dataset
 if(playback&&!['history','play','live','close'].includes(a)){toast('请先返回实时画面，再操作当前数据。',true);return}
 switch(a){
  case 'close':dialog.close();break
  case 'profile':profile();break
  case 'view':if(id==='home'){selected='';$('[name="focus"]').value='';drawScene()}scene.view(id);break
  case 'zoom':scene.zoom(+id);break
  case 'labels':labels=!labels;b.classList.toggle('off',!labels);drawScene();break
  case 'expand':$('.scene-panel').classList.toggle('enlarged');document.body.classList.toggle('fixed',$('.scene-panel').classList.contains('enlarged'));break
  case 'history':
   if(playback){stopReplay();drawScene();break}
   $('.hero').classList.add('reviewing');$('#queue').inert=true;$('.hero aside').inert=true;playback={frames:s.snapshots,index:0};$('#sceneTop').hidden=true;$('.stage-controls').hidden=true;replayBar();break
  case 'live':stopReplay();drawScene();refresh(true);break
  case 'play':
   if(playTimer){clearInterval(playTimer);playTimer=null}
   else{if(playback.index===playback.frames.length-1)playback.index=0;playTimer=setInterval(step,700)}
   replayBar();break
  case 'device':location.hash='monitor/'+id;break
  case 'camera':scene.view('camera');break
  case 'cmd':command(id);break
  case 'crane':deviceDetails(id);break
  case 'task':taskDetails(id);break
  case 'pile':pileDetails(id);break
  case 'alarm':alarmDetail(id);break
  case 'new':formTask();break
  case 'edit':formTask(id);break
  case 'move':moveStock(id);break
  case 'savePile':case 'saveMaterial':editData(a,id);break
  case 'up':case 'down':send('reorderTask',{id,direction:a},'已调整队列顺序');break
  case 'dispatch':case 'accept':case 'start':case 'pause':case 'resume':case 'cancel':case 'abort':case 'complete':taskChange(a,id);break
  case 'tab':tab=id;filter={};if(id==='custom')filter={since:ymd(Date.parse(s.now)-6*864e5),until:ymd(s.now)};render();break
  case 'reset':filter={};if(tab==='custom')filter={since:ymd(s.now),until:ymd(s.now)};render();break
  case 'export':if(exportRows?.length)csv(exportTitle,exportRows);break
 }
}
document.addEventListener('click',click)
dialog.addEventListener('submit',e=>{e.preventDefault();if(submitHandler&&!pending)submitHandler(Object.fromEntries(new FormData(e.target)))})
dialog.addEventListener('click',e=>{if(e.target===dialog)dialog.close()})
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!dialog.open&&$('.enlarged'))$('[data-act="expand"]').click()})
main.addEventListener('input',e=>{
 if(e.target.name==='q'&&!e.isComposing){filter.q=e.target.value;render()}
 if(e.target.name==='seek'&&playback){
  clearInterval(playTimer);playTimer=null;playback.index=+e.target.value;drawScene()
  const {frames,index}=playback
  $('.replay-ui span').textContent='历史快照　'+dt(frames[index].time)+(index>0&&Date.parse(frames[index].time)-Date.parse(frames[index-1].time)>60000?'　采样中断超过 1 分钟':'')
  $('[data-act="play"]').innerHTML=icon('Play',16)
 }
})
main.addEventListener('compositionend',e=>{if(e.target.name==='q'){filter.q=e.target.value;render()}})
main.addEventListener('change',e=>{
 const {name,value}=e.target
 if(name==='focus'){selected=value;drawScene();if(crane(value)||pile(value))scene.focus(value);else scene.view('home');return}
 if(e.target.closest('.filters')){filter[name]=value;render()}
})
window.addEventListener('hashchange',()=>{document.body.classList.remove('fixed');navigate()})
clock();setInterval(clock,1000);refresh();setInterval(()=>{if(!document.hidden)refresh()},2000)
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh(true)})
