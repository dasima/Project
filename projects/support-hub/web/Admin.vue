<script setup>
import {computed, ref, onMounted, nextTick, watch} from 'vue'
import {LayoutDashboard, MessagesSquare, Library, ListChecks, SlidersHorizontal, RefreshCw, Plus, ChevronRight, ChevronLeft, Search, X, Headphones, ShieldCheck, Star, MessageSquare, LoaderCircle, Check, Inbox, Database, BookOpen} from 'lucide-vue-next'

const props=defineProps({api:{type:Function,required:true},notify:{type:Function,required:true}})
const nav=[['overview','运营概览',LayoutDashboard],['turns','问答记录',MessagesSquare],['kb','知识库',Library],['reviews','质检待办',ListChecks],['rules','评分规则',SlidersHorizontal]]
const categories=['充值','会员时长','会员权益','云盘文件','播放记录','下载记录']
const methods={exact:'精确匹配',local:'本地检索',hybrid:'混合检索','hybrid+llm':'模型重排','local-fallback':'本地降级'}
const statuses={published:'已发布',draft:'草稿',offline:'已下线',open:'待认领',claimed:'处理中',resolved:'已完成'}
const modeNames={local:'本地检索',bailian:'百炼向量','bailian+llm':'百炼向量与重排'}
const sourceLabels={pc:'电脑网页',mobile:'移动网页',android:'安卓应用',ios:'iOS 应用',harmony:'鸿蒙应用',wechat:'微信小程序',web:'网页'}
const dims=[['evidence','事实依据','回答须有可核验的来源'],['intent','意图匹配','答复应与所选问题一致'],['action','行动指引','提供结果或可执行的下一步'],['privacy','隐私权限','保护敏感信息，防止越权']]
const tab=ref('overview'), busy=ref(false), failure=ref(''), db=ref(null), last=ref('')
const search=ref(''), category=ref(''), filter=ref(''), page=ref(1), size=10
const editRules=ref({}), modal=ref(), panel=ref(''), modalError=ref(''), selected=ref(null), doc=ref({}), review=ref(null), note=ref(''), reply=ref(''), confirmAction=ref('')
const time=(s)=>s?new Date(s).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}):'—'
const newest=(a,b)=>new Date(b.createdAt)-new Date(a.createdAt)
const turns=computed(()=>[...(db.value?.turns||[])].sort(newest))
const byTurn=computed(()=>new Map(turns.value.map(t=>[t.id,t])))
const knowledge=computed(()=>db.value?.knowledge||[])
const reviews=computed(()=>[...(db.value?.reviews||[])].sort(newest))
const todo=computed(()=>reviews.value.filter(x=>x.state!=='resolved'))
const live=computed(()=>knowledge.value.filter(k=>k.status==='published'))
const replies=computed(()=>turns.value.flatMap(t=>t.replies||[]))
const handoffs=computed(()=>turns.value.filter(t=>t.handoff))
const mean=(list)=>list.length?(list.reduce((a,b)=>a+b,0)/list.length).toFixed(1):'—'
const rated=computed(()=>replies.value.filter(r=>r.stars>0))
const answered=computed(()=>turns.value.filter(t=>t.replies?.length))
const total=computed(()=>dims.reduce((s,d)=>s+Number(editRules.value[d[0]]||0),0))
const stats=computed(()=>[
  [MessageSquare,'咨询问题',turns.value.length,answered.value.length+' 条已有回复','turns',''],
  [BookOpen,'在线知识',live.value.length,knowledge.value.filter(k=>k.draft||k.status==='draft').length+' 条含草稿','kb',''],
  [ShieldCheck,'平均质检分',mean(replies.value.filter(r=>r.score).map(r=>r.score.total)),replies.value.length+' 条回复','turns','answered'],
  [Headphones,'待人工回复',handoffs.value.length,'查看待接管咨询','turns','handoff']
])
const countByGroup=computed(()=>categories.map(c=>[c,turns.value.filter(t=>t.choices?.[0]?.category===c).length]))
const countMax=computed(()=>Math.max(1,...countByGroup.value.map(c=>c[1])))
const low=r=>r.stars>0 && r.stars<=db.value.rules.lowStars
const filters=computed(()=>({
  turns:[['','所有状态'],['handoff','待人工回复'],['uncertain','需澄清'],['answered','已有回复'],['low','用户低星'],['unsolved','未解决'],['blocked','曾被拦截']],
  kb:[['','全部状态'],['published','已发布'],['draft','含草稿'],['offline','已下线']],
  reviews:[['','全部状态'],['todo','未完成'],['open','待认领'],['claimed','处理中'],['resolved','已完成']]
})[tab.value]||[])
const rows=computed(()=>{
  let q=search.value.trim().toLowerCase(), c=category.value, f=filter.value
  const contains=(...v)=>!q||v.flat().join(' ').toLowerCase().includes(q)
  if(tab.value==='kb')return knowledge.value.filter(k=>{
    const d=k.draft||k
    return (!c||d.category===c||k.category===c)&&(!f||(f==='draft'?(k.draft||k.status==='draft'):f===k.status))&&contains(k.id,k.title,k.question,d.title,d.question,d.keywords,d.variants,k.template,d.template)
  }).sort((a,b)=>Number(!!(b.draft||b.status==='draft'))-Number(!!(a.draft||a.status==='draft')))
  if(tab.value==='reviews')return reviews.value.filter(r=>(!f||(f==='todo'?r.state!=='resolved':f===r.state))&&contains(r.id,r.reason,r.note,byTurn.value.get(r.turnId)?.query,r.turnId,r.replyId))
  return turns.value.filter(t=>{
    const a=t.replies||[]
    return (!c||t.choices?.[0]?.category===c)&&(!f||({handoff:t.handoff,uncertain:t.ambiguous,answered:a.length,low:a.some(low),unsolved:a.some(r=>r.resolved===false),blocked:a.some(r=>r.blocked)})[f])&&contains(t.id,t.query,a.map(r=>r.answer),a.map(r=>r.knowledgeId),(t.choices||[]).map(z=>z.id))
  })
})
const pages=computed(()=>Math.max(1,Math.ceil(rows.value.length/size)))
const view=computed(()=>rows.value.slice((page.value-1)*size,page.value*size))
watch([search,filter,category],()=>page.value=1)
watch(pages,n=>page.value=Math.min(n,page.value))
const title=computed(()=>nav.find(n=>n[0]===tab.value)?.[1])
const reset=()=>{search.value='';category.value='';filter.value='';page.value=1}
function go(t,f='',c=''){
  if(t==='rules'&&tab.value==='rules')return
  if(t!==tab.value&&tab.value==='rules'&&dirty.value&&!window.confirm('尚有未保存的规则，确认放弃修改？'))return
  tab.value=t; reset();filter.value=f;category.value=c
  if(t==='rules')revertRules()
}
const dirty=computed(()=>JSON.stringify(editRules.value)!==JSON.stringify(db.value?.rules))
function revertRules(){editRules.value={...db.value?.rules}}
async function refresh(){
  const state=await props.api('/ops/state')
  db.value=state
  last.value=new Date().toLocaleTimeString('zh-CN',{hour12:false})
  revertRules()
}
async function load(){
  if(busy.value)return
  if(db.value&&tab.value==='rules'&&dirty.value&&!window.confirm('刷新会放弃尚未保存的修改，是否继续？'))return
  busy.value=true;failure.value=''
  try{await refresh()}catch(e){failure.value=e.message||'读取失败，请重试'}finally{busy.value=false}
}
onMounted(load)
function close(){modal.value?.close();panel.value='';modalError.value=''}
async function show(type){
  panel.value=type;modalError.value=''
  await nextTick()
  if(!modal.value.open)modal.value.showModal()
  modal.value.scrollTop=0
  const inner=modal.value.querySelector('.content')
  if(inner)inner.scrollTop=0
}
async function save(path,body,msg){
  if(busy.value)return
  busy.value=true;modalError.value='';failure.value=''
  try{
    await props.api('/ops/'+path,body)
    close()
    props.notify(msg)
    try{await refresh()}catch(e){failure.value='已保存，列表刷新失败。请重新加载。'}
  }catch(e){if(panel.value)modalError.value=e.message;else failure.value=e.message}
  finally{busy.value=false}
}
function turnDetail(t){selected.value=t;review.value=null;reply.value='';show('turn')}
function openReview(r){review.value=r;selected.value=byTurn.value.get(r.turnId);note.value=r.note||'';show('review')}
function updateReview(state){save('review',{id:review.value.id,state,note:note.value.trim()},state==='claimed'?'已认领待办':'已完成复核')}
function humanReply(){save('reply',{turnId:selected.value.id,answer:reply.value.trim()},'已发送人工回复')}
const fields=['title','category','question','mode','template','source','fallback','escalation','variants','keywords','required','intent']
const normalizeList=v=>[...new Set(v.split(/[\n，,；;]/).map(x=>x.trim()).filter(Boolean))]
function edit(k){
  selected.value=k||null
  const d=k?.draft||k||{category:category.value||categories[0],mode:'直接答复'}
  doc.value=Object.fromEntries(fields.map(f=>[f,Array.isArray(d[f])?d[f].join('\n'):d[f]||'']))
  show('edit')
}
const knowledgeActions={publish:'发布',discard:'丢弃草稿',offline:'下线',restore:'恢复上线'}
const kbActionHelp={
  publish:'发布后，新的咨询将使用该版本。历史回复保持原样。',
  offline:'下线后，新咨询将不再匹配本条知识。可随时恢复。',
  restore:'恢复后，新咨询可以再次匹配此版本。未发布的修改保持草稿状态。',
  discard:'未发布的修改将丢失。此操作无法撤销。'
}
function confirmKB(k,a){selected.value=k;confirmAction.value=a;show('confirm')}
function saveKB(action){
  const k=selected.value
  const body={id:k?.id||'',version:k?.version||0,action}
  if(action==='save'){
    body.doc={...doc.value}
    for(const f of ['variants','keywords','required'])body.doc[f]=normalizeList(body.doc[f])
    if(body.doc.variants.length>50||body.doc.keywords.length>50){modalError.value='相似问法和关键词各最多 50 条';return}
  }
  save('knowledge',body,action==='save'?'草稿已保存':'知识已更新')
}
const grade=(r)=>r.stars?r.stars+' 星':'未评价'
const resolution=(r)=>r.resolved===true?'已解决':r.resolved===false?'未解决':'待确认'
const candidate=(r)=>selected.value?.choices?.find(c=>c.id===r.knowledgeId)?.question
const relevantReplies=computed(()=>selected.value?.replies?.filter(r=>!review.value?.replyId||r.id===review.value.replyId)||[])
const targetDoc=computed(()=>confirmAction.value==='publish'?(selected.value?.draft||selected.value):selected.value)
</script>

<template>
  <div id="ops-hub">
    <aside>
      <div class="subtle rail-title">工作空间</div>
      <nav aria-label="运营功能">
        <button v-for="[key,label,icon] in nav" :key="key" :class="{active:tab===key}" :aria-current="tab===key?'page':null" @click="go(key)">
          <component :is="icon" :size="18"/>{{label}}<span v-if="key==='reviews' && todo.length" class="pill caution">{{todo.length}}</span>
        </button>
      </nav>
      <div class="rail-bottom" v-if="db"><Database :size="15"/>{{db.storage}} · {{modeNames[db.mode]||db.mode}}</div>
    </aside>
    <div class="workspace">
      <div class="band">
        <h1>{{title}}</h1>
        <div class="row"><small class="sync" v-if="last">更新于 {{last}}</small>
          <button class="button" :disabled="busy" @click="load"><RefreshCw :size="15" :class="{spin:busy}"/>刷新</button>
          <button v-if="tab==='kb'" class="button primary" @click="edit()"><Plus :size="16"/>新增知识</button>
        </div>
      </div>
      <div v-if="failure" role="alert" class="error">{{failure}}</div>
      <div v-if="!db && busy" class="empty"><LoaderCircle class="spin"/>正在加载</div>
      <template v-if="db">
        <template v-if="tab==='overview'">
          <div class="metrics">
            <button class="metric box" v-for="([icon,key,value,hint,target,f],i) in stats" :key="key" @click="go(target,f)">
              <span class="between"><span>{{key}}</span><i :class="'tint'+i"><component :is="icon" :size="18"/></i></span>
              <strong>{{value}}</strong><small>{{hint}}<ChevronRight :size="13"/></small>
            </button>
          </div>
          <div class="split">
            <section class="box padded">
              <div class="between"><h2>咨询分类</h2><small>按首个候选统计</small></div>
              <div class="bars">
                <button v-for="[group,n] in countByGroup" :key="group" class="bar" @click="go('turns','',group)">
                  <span>{{group}}</span><i><i :style="{width:(n/countMax*100)+'%'}"></i></i><b>{{n}}</b>
                </button>
              </div>
            </section>
            <section class="box padded">
              <div class="between"><h2>服务质量</h2><button class="link" @click="go('reviews','todo')">质检待办<ChevronRight :size="14"/></button></div>
              <div class="quality">
                <div><Star :size="16"/>用户平均星级 <b>{{mean(rated.map(r=>r.stars))}}<small> / 5</small></b></div>
                <div>星评覆盖率 <b>{{replies.length?Math.round(100*rated.length/replies.length)+'%':'—'}}</b></div>
                <div>用户确认解决 <b>{{replies.filter(r=>r.resolved===true).length}} 条</b></div>
                <button @click="go('turns','unsolved')">未解决的回复 <b>{{replies.filter(r=>r.resolved===false).length}} 条</b></button>
                <button @click="go('reviews','todo')">未完成复核 <b>{{todo.length}} 条</b></button>
              </div>
            </section>
          </div>
          <section class="box">
            <div class="between sectionTitle"><h2>最近咨询</h2><button class="link" @click="go('turns')">查看全部<ChevronRight :size="14"/></button></div>
            <button class="recent" v-for="t in turns.slice(0,5)" :key="t.id" @click="turnDetail(t)">
              <span class="pill">{{t.choices?.[0]?.category||'未分类'}}</span><span class="cut">{{t.query}}</span>
              <span v-if="t.handoff" class="pill caution">待人工回复</span><small>{{time(t.createdAt)}}</small><ChevronRight :size="15"/>
            </button>
            <div class="empty" v-if="!turns.length"><Inbox :size="28"/>暂无咨询，用户提问后将在这里显示</div>
          </section>
        </template>
        <form v-else-if="tab==='rules'" @submit.prevent="save('rules',editRules,'评分规则已更新')">
          <div class="split rules">
            <section class="box padded">
              <div class="between"><h2>质检权重</h2><span class="pill" :class="{caution:total!==100}">合计 {{total}} / 100</span></div>
              <p class="subtle">单项范围 5 至 60 分，四项合计须为 100 分。</p>
              <label class="weight" v-for="[k,name,desc] in dims" :key="k">
                <span>{{name}}<small>{{desc}}</small></span>
                <input class="number" type="number" :aria-label="name" v-model.number="editRules[k]" min="5" max="60" required>分
              </label>
            </section>
            <section class="box padded thresholds">
              <div class="between"><h2>处理阈值</h2><span class="pill">规则 v{{db.rules.version}}</span></div>
              <label>最低发送分数<input type="number" v-model.number="editRules.threshold" min="60" max="100" required></label>
              <small>范围 60 至 100 分。低于阈值的候选回复会被拦截。安全检查始终生效。</small>
              <label>低星复核范围<select v-model.number="editRules.lowStars"><option :value="1">仅 1 星</option><option :value="2">1 至 2 星</option><option :value="3">1 至 3 星</option></select></label>
              <small>用户评价落入范围时进入复核。未评价的回复不计为低星。</small>
              <p class="callout">保存后对新回复生效，历史质检分及对应版本保持不变。</p>
            </section>
          </div>
          <div class="row end"><button type="button" class="button" :disabled="!dirty||busy" @click="revertRules">撤销修改</button><button class="button primary" :disabled="!dirty||busy||total!==100"><Check :size="16"/>保存规则</button></div>
        </form>
        <section class="box" v-else>
          <div class="tools">
            <label class="find"><Search :size="16"/><input type="search" v-model="search" :aria-label="'搜索'+title" :placeholder="tab==='kb'?'搜索编号、问法、话术':tab==='reviews'?'搜索原问、原因、备注':'搜索原问、回复、知识编号'"></label>
            <select v-if="tab!=='reviews'" v-model="category" aria-label="分类"><option value="">{{tab==='turns'?'首选分类':'全部分类'}}</option><option v-for="c in categories" :key="c">{{c}}</option></select>
            <select v-model="filter" aria-label="筛选状态"><option v-for="[val,label] in filters" :key="val" :value="val">{{label}}</option></select>
            <button v-if="search||category||filter" class="link" @click="reset">清除筛选</button>
          </div>
          <div class="scroll" v-if="view.length">
            <table v-if="tab==='kb'" class="kb-table">
              <thead><tr><th>答案编号</th><th>标准问题</th><th>分类</th><th>处理方式</th><th>状态</th><th>操作</th></tr></thead>
              <tbody><tr v-for="k in view" :key="k.id">
                <td><b>{{k.id}}</b><small>v{{k.version}}</small></td>
                <td class="question"><button class="textbtn" @click="edit(k)">{{(k.draft||k).title}}</button><small>{{(k.draft||k).question||'尚未填写问题'}}</small></td>
                <td>{{(k.draft||k).category}}</td><td>{{(k.draft||k).mode}}</td>
                <td><span class="pill" :class="k.status">{{statuses[k.status]}}</span><small v-if="k.draft&&k.status!=='draft'">另有草稿</small></td>
                <td><div class="actions">
                  <button class="link" @click="edit(k)">编辑</button>
                  <template v-if="k.draft||k.status==='draft'"><button class="link" @click="confirmKB(k,'publish')">发布</button><button class="link subtle" @click="confirmKB(k,'discard')">丢弃草稿</button></template>
                  <button class="link subtle" v-if="k.status!=='draft'" @click="confirmKB(k,k.status==='offline'?'restore':'offline')">{{k.status==='offline'?'恢复':'下线'}}</button>
                </div></td>
              </tr></tbody>
            </table>
            <table v-if="tab==='turns'" class="turns-table">
              <thead><tr><th>提问时间</th><th>用户问题</th><th>处理情况</th><th>回复质检</th><th>星评</th><th>操作</th></tr></thead>
              <tbody><tr v-for="t in view" :key="t.id">
                <td>{{time(t.createdAt)}}</td>
                <td class="question"><button class="textbtn" @click="turnDetail(t)">{{t.query}}</button><small>{{methods[t.method]||t.method}} · {{t.choices?.[0]?.category||'未分类'}}</small></td>
                <td><span class="pill" :class="{caution:t.handoff||t.ambiguous}">{{t.handoff?'待人工回复':t.ambiguous?'需澄清':t.replies?.length?'已有回复':'待选问题'}}</span><small>{{t.replies?.length||0}} 条回复</small></td>
                <td>{{mean((t.replies||[]).filter(r=>r.score).map(r=>r.score.total))}}</td>
                <td>{{mean((t.replies||[]).filter(r=>r.stars>0).map(r=>r.stars))}}</td>
                <td><button class="link" @click="turnDetail(t)">{{t.handoff?'人工回复':'查看详情'}}<ChevronRight :size="14"/></button></td>
              </tr></tbody>
            </table>
            <table v-if="tab==='reviews'" class="reviews-table">
              <thead><tr><th>创建时间</th><th>用户问题</th><th>复核原因</th><th>状态</th><th>操作</th></tr></thead>
              <tbody><tr v-for="r in view" :key="r.id">
                <td>{{time(r.createdAt)}}</td><td class="question"><button class="textbtn" @click="openReview(r)">{{byTurn.get(r.turnId)?.query||r.turnId}}</button><small v-if="r.note">{{r.note}}</small></td>
                <td class="wrap">{{r.reason}}</td><td><span class="pill" :class="r.state">{{statuses[r.state]}}</span></td>
                <td><button class="link" @click="openReview(r)">{{r.state==='open'?'查看并认领':r.state==='claimed'?'处理':'查看详情'}}<ChevronRight :size="14"/></button></td>
              </tr></tbody>
            </table>
          </div>
          <div class="empty" v-else><Inbox :size="30"/>{{search||category||filter?'没有符合筛选条件的记录':'暂无'+title}}</div>
          <div class="between pager"><small>共 {{rows.length}} 条</small><div class="row" v-if="pages>1"><button class="button" aria-label="上一页" :disabled="page===1" @click="page--"><ChevronLeft :size="15"/></button>{{page}} / {{pages}}<button class="button" aria-label="下一页" :disabled="page>=pages" @click="page++"><ChevronRight :size="15"/></button></div></div>
        </section>
      </template>
    </div>

    <dialog ref="modal" :class="{narrow:panel==='confirm'}" aria-labelledby="ops-title" @cancel="busy?$event.preventDefault():close()">
      <template v-if="panel">
        <div class="between modalhead">
          <h2 id="ops-title">{{panel==='edit'?(selected?'编辑知识':'新增知识'):panel==='turn'?'问答详情':panel==='review'?'质检复核':knowledgeActions[confirmAction]+'确认'}}</h2>
          <button class="close" aria-label="关闭" :disabled="busy" @click="close"><X :size="20"/></button>
        </div>
        <div class="content">
          <template v-if="panel==='edit'">
            <p class="callout" v-if="selected">{{selected.id}} · v{{selected.version}}　保存草稿不会更改已发布的内容。</p>
            <form id="ops-doc" class="fields" @submit.prevent="saveKB('save')">
              <label>分类<select v-model="doc.category" :disabled="!!selected"><option v-for="c in categories" :key="c">{{c}}</option></select></label>
              <label>处理方式<select v-model="doc.mode"><option v-for="m in ['直接答复','只读查询','人工处理']" :key="m">{{m}}</option></select></label>
              <label class="full">标题 *<input v-model.trim="doc.title" required maxlength="80" placeholder="例如会员续费未生效"></label>
              <label class="full">标准问题<input v-model.trim="doc.question" maxlength="300" placeholder="填写用户最常问的完整问题"></label>
              <label>相似问法<textarea v-model="doc.variants" placeholder="每行一条" rows="3"></textarea></label>
              <label>关键词<textarea v-model="doc.keywords" placeholder="每行一条" rows="3"></textarea></label>
              <label class="full">标准话术<textarea v-model.trim="doc.template" rows="3" maxlength="1500" placeholder="核验业务信息后可使用的回复"></textarea></label>
              <label class="full">备用话术<textarea v-model.trim="doc.fallback" rows="2" maxlength="1500" placeholder="客户信息不完整或查询失败时使用"></textarea></label>
              <label class="full">回复依据<input v-model.trim="doc.source" placeholder="业务规则、帮助文档或接口名称"></label>
              <label>所需信息<textarea rows="2" v-model="doc.required" placeholder="每行填写一项必要条件"></textarea></label>
              <label>转人工条件<textarea rows="2" v-model.trim="doc.escalation" placeholder="哪些情况需要人工处理"></textarea></label>
            </form>
          </template>
          <template v-else-if="panel==='confirm'">
            <p class="subtle">{{kbActionHelp[confirmAction]}}</p>
            <h3>{{targetDoc.id||selected.id}} · {{targetDoc.title}}</h3>
            <p>{{targetDoc.question}}</p>
            <template v-if="confirmAction==='publish'||confirmAction==='restore'">
              <h3>标准话术</h3><p>{{targetDoc.template||'未填写'}}</p>
              <h3>备用话术</h3><p>{{targetDoc.fallback||'未填写'}}</p>
              <h3>回复依据</h3><p>{{targetDoc.source||'未填写'}}</p>
            </template>
          </template>
          <template v-else>
            <div class="callout" v-if="review">{{statuses[review.state]}} · {{review.reason}}</div>
            <template v-if="selected">
              <div class="between"><h3>用户原问</h3><small>{{time(selected.createdAt)}}</small></div>
              <p>{{selected.query}}</p>
              <small>{{sourceLabels[selected.source]||'网页'}}　{{selected.selected?'首次主动展开 '+selected.selected:'暂无额外点选'}}</small>
              <small v-if="selected.requestedAt">申请人工 {{time(selected.requestedAt)}}　{{selected.agentAt?'首次接手 '+time(selected.agentAt):'等待人工回复'}}</small>
              <small>{{selected.id}} · {{methods[selected.method]||selected.method}} {{selected.ambiguous?' · 需澄清':''}}</small>
              <details v-if="selected.choices?.length" :open="panel==='turn'">
                <summary>候选问题（{{selected.choices.length}}）</summary>
                <div class="choice" v-for="z in selected.choices" :key="z.id"><span>{{z.id}}</span><div>{{z.question}}</div><small v-if="typeof z.similarity==='number'">{{z.similarity.toFixed(3)}}</small></div>
              </details>
              <div v-for="r in relevantReplies" :key="r.id" class="response">
                <div class="between"><b>{{r.author==='human'?'人工回复':'智能回复'}} · {{r.knowledgeId||r.id}}{{r.version?' / v'+r.version:''}}</b><small>{{time(r.createdAt)}}</small></div>
                <p class="subtle" v-if="candidate(r)">{{candidate(r)}}</p>
                <p>{{r.answer}}</p>
                <small v-if="r.resolvedAt">用户确认解决于 {{time(r.resolvedAt)}}</small>
                <div class="row"><span class="pill published" v-if="r.score">质检 {{r.score.total}} 分</span><span class="pill" :class="{caution:low(r)}">{{grade(r)}}</span><span class="pill" :class="{caution:r.resolved===false}">{{resolution(r)}}</span></div>
                <small v-if="r.score">规则 v{{r.score.version}}　<span v-for="[k,name] in dims" :key="k">{{name}} {{r.score[k]}}　</span></small>
                <small v-if="r.score?.reasons?.length">{{r.score.reasons.join('、')}}</small>
                <small v-if="r.advisory">模型辅助复核 · {{r.advisory}}</small>
                <p class="error" v-if="r.blocked">候选已拦截 · {{r.blocked.total}} 分　{{r.blocked.reasons?.join('、')}}</p>
              </div>
              <p v-if="!relevantReplies.length" class="subtle">暂无对应回复</p>
            </template>
            <template v-if="panel==='review'">
              <label v-if="review.state!=='resolved'">处置备注<textarea rows="3" maxlength="500" v-model="note" placeholder="记录问题原因及改进措施，结单前必填"></textarea></label>
              <div class="callout" v-else>处置记录 · {{review.note}}</div>
            </template>
            <label v-else>人工回复<textarea rows="4" v-model="reply" maxlength="1000" placeholder="请核对回复依据，勿索取密码、验证码等敏感信息"></textarea></label>
          </template>
        </div>
        <div class="error" role="alert" v-if="modalError">{{modalError}}</div>
        <div class="row foot">
          <button class="button" :disabled="busy" @click="close">{{review?.state==='resolved'?'关闭':'取消'}}</button>
          <button v-if="panel==='edit'" class="button primary" :disabled="busy||!doc.title?.trim()" type="submit" form="ops-doc">保存草稿</button>
          <button v-else-if="panel==='confirm'" class="button primary" :disabled="busy" @click="saveKB(confirmAction)">确认{{knowledgeActions[confirmAction]}}</button>
          <button v-else-if="panel==='turn'" class="button primary" :disabled="busy||!reply.trim()" @click="humanReply">发送回复</button>
          <template v-else-if="panel==='review'">
            <button v-if="selected" class="button" @click="turnDetail(selected)">查看问答</button>
            <button v-if="review.state==='open'" class="button primary" :disabled="busy" @click="updateReview('claimed')">认领待办</button>
            <button v-if="review.state==='claimed'" class="button primary" :disabled="busy||!note.trim()" @click="updateReview('resolved')">完成复核</button>
          </template>
        </div>
      </template>
    </dialog>
  </div>
</template>
<style scoped>
#ops-hub{--ink:#172944;--muted:#65768d;--border:#e2e8f1;--primary:#315ee4;--pale:#edf3ff;--gap:20px;display:grid;grid-template-columns:216px minmax(0,1fr);background:#f5f7fb;color:var(--ink);min-height:calc(100dvh - 72px);font-size:14px;line-height:1.6;text-align:left;font-variant-numeric:tabular-nums}
#ops-hub *{box-sizing:border-box}
button,input,textarea,select{font:inherit;color:inherit}
button{padding:0;background:none;border:none;cursor:pointer;transition:color .15s ease,background .15s ease,border-color .15s ease}
button:disabled{opacity:.48;cursor:not-allowed}
button:focus-visible,summary:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
small,.subtle{font-size:12.5px;color:var(--muted);font-weight:400}
small{display:block;overflow-wrap:anywhere}
h1,h2,h3,p{margin:0;letter-spacing:0}
h1{font-size:24px;line-height:1.4;font-weight:650}
h2{font-size:17px;font-weight:650}
h3{font-size:14px;font-weight:600}
p{overflow-wrap:anywhere;white-space:pre-wrap;line-height:1.75}
b{font-weight:600}
aside{background:white;border-right:1px solid var(--border);padding:29px 16px 22px;display:flex;flex-direction:column;gap:13px}
.rail-title{padding-left:17px;letter-spacing:1.4px}
.rail-bottom{display:flex;align-items:center;gap:8px;margin-top:auto;padding:16px 10px 0;border-top:1px solid var(--border);font-size:12px;color:var(--muted)}
nav{display:grid;gap:5px}
nav button{display:flex;align-items:center;gap:13px;padding:13px 16px;color:#52647d;font-weight:500;border-radius:9px;white-space:nowrap}
nav button:hover,.recent:hover,.bar:hover,.quality button:hover{background:#f5f8ff}
nav button.active{background:var(--pale);color:var(--primary);font-weight:600}
nav .pill{margin-left:auto;padding:0 6px}
.workspace{min-width:0;width:100%;max-width:1390px;margin:0 auto;padding:30px clamp(18px,3vw,44px) 46px;display:flex;flex-direction:column;gap:var(--gap)}
.band,.row,.between,.tools,.actions{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.band,.between{justify-content:space-between}
.row.end{justify-content:flex-end}
.tools,.sectionTitle{padding:18px 22px}
.button,.link,.close{min-height:34px;display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;font-size:13px;font-weight:500}
.button{border-radius:8px;padding:6px 13px;background:white;border:1px solid #dbe2ec}
.button:not(:disabled):hover{color:var(--primary);border-color:#9cb6ff}
.button.primary{background:#3665ef;color:white;border-color:#3665ef}
.button.primary:not(:disabled):hover{background:#254fd1;color:white;border-color:#254fd1}
.link{color:var(--primary);min-height:26px;gap:3px}
.link.subtle{color:var(--muted)}
.link:hover,.textbtn:hover{color:#163fc1;text-decoration:underline}
.box{background:white;border:1px solid var(--border);border-radius:14px;box-shadow:0 2px 5px #18376003;min-width:0}
.padded{padding:22px 24px}
.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px}
.metric{text-align:left;padding:18px 21px;display:flex;flex-direction:column;gap:5px}
.metric:hover{border-color:#a5bdf9}
.metric .between{width:100%;color:#52647d}
.metric strong{font-size:30px;line-height:1.3;font-weight:650}
.metric small{display:flex;gap:2px;align-items:center}
.metric i{display:grid;place-items:center;width:34px;height:34px;border-radius:10px;background:var(--pale);color:var(--primary)}
.metric .tint1{background:#e3f8f3;color:#00876b}
.metric .tint2{background:#f1ebff;color:#7852d6}
.metric .tint3{background:#fff3e1;color:#c67416}
.split{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(280px,1fr);gap:var(--gap)}
.bars,.quality{display:grid;margin-top:15px}
.bar{display:grid;grid-template-columns:63px minmax(0,1fr) 32px;gap:14px;text-align:left;align-items:center;min-height:34px;font-size:13px}
.bar b{text-align:right}
.bar i{height:8px;border-radius:4px;background:#edf1f7;display:block}
.bar i i{background:#507bf4}
.quality>*{display:flex;width:100%;align-items:center;gap:6px;min-height:41px;font-size:13.5px;color:#4b5d76;border-bottom:1px solid #eff2f6}
.quality>*:last-child{border-bottom:0}
.quality b{margin-left:auto;color:var(--ink);font-size:15px}
.quality small{display:inline}
.quality svg{color:#d18b24}
.recent{display:flex;align-items:center;gap:14px;padding:15px 22px;width:100%;border-top:1px solid #edf0f5}
.recent small{white-space:nowrap}
.cut{flex:1;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.pill{background:#edf3ff;color:#315ee4;font-size:12px;display:inline-flex;align-items:center;white-space:nowrap;padding:2px 8px;border-radius:6px;line-height:1.7}
.pill.caution,.pill.open{color:#a6590c;background:#fff2de}
.pill.published,.pill.resolved{color:#08785d;background:#e1f7ed}
.pill.offline,.pill.draft{color:#596983;background:#eef1f6}
.error,.callout{padding:10px 14px;border-radius:8px;font-size:13px;line-height:1.7}
.error{background:#fff0f0;color:#a43535}
.callout{background:#eff5ff;color:#38598f}
label{display:grid;gap:6px;font-size:13px;font-weight:500;color:#40546e}
input,select,textarea{display:block;max-width:100%;min-width:0;padding:8px 11px;border-radius:8px;background:white;font-size:13px;font-weight:400;border:1px solid #d9e1ed;outline-color:var(--primary);line-height:1.5;color:var(--ink)}
textarea{resize:vertical}
input::placeholder,textarea::placeholder{color:#78869a}
select{padding-right:24px;cursor:pointer}
.find{position:relative;flex:1;max-width:350px;min-width:180px}
.find svg{position:absolute;top:11px;left:12px;color:#78869a}
.find input{width:100%;padding-left:36px}
.scroll{overflow:auto}
table{width:100%;border-collapse:collapse;text-align:left;font-size:13px}
th,td{padding:14px 15px;white-space:nowrap;border-bottom:1px solid #edf1f6;vertical-align:middle}
th:first-child,td:first-child{padding-left:22px}
th:last-child,td:last-child{padding-right:22px}
th{background:#f7f9fc;color:#50617a;font-size:12px;font-weight:500}
td.question{min-width:184px;width:39%;max-width:410px;white-space:normal;overflow-wrap:anywhere}
td small{margin-top:3px;line-height:1.55}
td.wrap{white-space:normal;min-width:130px}
.textbtn{text-align:left;font-weight:500;font-size:14px;overflow-wrap:anywhere;max-width:100%;white-space:normal}
.actions{min-width:100px;gap:2px 10px}
tbody tr:hover{background:#fafcff}
.pager{padding:14px 22px;font-size:13px}
.empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;color:var(--muted);min-height:140px;font-size:13px;text-align:center;padding:24px}
.empty svg{color:#a4b4cc}
.rules{margin-bottom:20px}
.rules p,.thresholds label{margin-top:16px}
.thresholds small,.weight small{margin-top:5px}
.weight{display:grid;grid-template-columns:1fr 74px 14px;gap:10px;align-items:center;padding:17px 0;border-bottom:1px solid var(--border);font-size:14px}
.weight:last-child{border:0;padding-bottom:0}
dialog{color:var(--ink);background:white;border:0;border-radius:18px;padding:0;margin:auto;width:min(640px,calc(100% - 28px));max-height:90dvh;max-width:100%;box-shadow:0 24px 80px #17294433;overflow:hidden}
dialog[open]{display:flex;flex-direction:column}
dialog.narrow{width:min(465px,calc(100% - 28px))}
dialog::backdrop{background:#10234357}
.modalhead,.foot{padding:16px 24px;flex:none}
.modalhead{border-bottom:1px solid var(--border)}
.foot{border-top:1px solid var(--border);justify-content:flex-end}
.close{width:32px;border-radius:6px;color:var(--muted)}
.close:hover{background:#f2f5fb}
.content{padding:22px 24px;overflow:auto;overscroll-behavior:contain;display:flex;flex-direction:column;gap:13px;min-width:0}
.content>*{flex:none;min-width:0}
.content label{margin:0}
.content p,.content b{overflow-wrap:anywhere}
.fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:15px}
.fields .full{grid-column:1/-1}
.fields label{min-width:0}
.response{border:1px solid var(--border);border-radius:12px;padding:14px 16px;display:grid;gap:10px}
.response .between b{font-size:13px}
.response p.subtle{font-size:13px;color:#546a89}
summary{cursor:pointer;font-size:13px;color:var(--primary);padding:6px 0}
.choice{display:grid;grid-template-columns:78px 1fr auto;gap:8px;border-bottom:1px solid #eef2f6;padding:9px 0;font-size:13px;overflow-wrap:anywhere}
.choice span{font-weight:500;color:#47608a}
.spin{animation:turn 1.1s linear infinite}
@keyframes turn{to{transform:rotate(360deg)}}
@media(max-width:1110px){
 #ops-hub{grid-template-columns:177px minmax(0,1fr);--gap:16px}
 aside{padding:24px 10px}nav button{padding:12px 10px;gap:9px}.metric{padding:16px}.metrics{gap:12px}.workspace{padding:22px 20px}.padded{padding:18px}
}
@media(max-width:940px){
 #ops-hub{display:block;min-height:calc(100dvh - 60px)}
 aside{padding:8px 14px;border:0;border-bottom:1px solid var(--border)}
 nav{display:flex;overflow:auto;gap:5px}nav button{padding:10px 14px;gap:6px}
 .rail-title,.rail-bottom{display:none}
}
@media(max-width:720px){
 #ops-hub{--gap:13px}.workspace{padding:18px 13px 32px}
 h1{font-size:20px}h2{font-size:16px}.metrics{grid-template-columns:1fr 1fr;gap:10px}.metric{padding:12px 14px}.metric .between{gap:3px;font-size:13px}.metric i{height:26px;width:26px;border-radius:7px}.metric strong{font-size:24px}
 .split{grid-template-columns:minmax(0,1fr)}.sync{display:none}.tools,.sectionTitle{padding:14px}.find{min-width:100%}
 .tools select{flex:1}.recent{padding:13px;gap:8px}.recent small{display:none}
 nav button{font-size:13px;padding:9px 10px}.padded{padding:16px}.bar{min-height:35px}
 .content{padding:16px}.modalhead,.foot{padding:12px 16px}.fields{grid-template-columns:1fr}.foot{gap:7px}.foot .button{padding:7px 10px}.button{padding:7px 10px}
 table,tbody{display:block}
 thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
 tbody tr{display:flex;align-items:center;flex-wrap:wrap;gap:6px 13px;border-top:1px solid var(--border);padding:15px}
 tbody tr td,tbody tr td:first-child,tbody tr td:last-child{display:block;padding:0;border:0;max-width:100%;white-space:normal;font-size:12px;color:var(--muted)}
 tbody tr td small{display:inline;margin-left:5px}
 tbody tr td.question{flex:0 0 100%;order:-1;color:var(--ink)}
 tbody tr td.question small{display:block;margin:4px 0}
 tbody tr td:last-child{margin-left:auto}
 .kb-table tbody tr td:last-child{flex:0 0 100%;margin:0}
 .kb-table .actions{gap:18px}
 .turns-table tr td:nth-child(4)::before{content:"质检 "}
 .turns-table tr td:nth-child(5)::before{content:"星评 "}
 .reviews-table td.wrap{flex:0 0 100%;overflow-wrap:anywhere}
}
</style>
