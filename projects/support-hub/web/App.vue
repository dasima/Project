<script setup>
import {computed,ref,onMounted,onBeforeUnmount} from 'vue'
import {Wallet,Clock3,Crown,Cloud,Clapperboard,Download,Star,ArrowUp,ChevronDown,ChevronRight,History,Headphones,PanelsTopLeft,RefreshCw,ShieldCheck,Check,Plus,LogOut,ArrowLeft,Flame,MessageCircleMore,X,LoaderCircle,ThumbsDown,ThumbsUp} from 'lucide-vue-next'
import Admin from './Admin.vue'
import bot from './cloud.svg'
import './app.css'
const home=ref({faqs:[],turns:[]}), route=ref(location.hash), selected=ref(''), current=ref(''), message=ref(''), busy=ref(false), toast=ref(''), error=ref(''), password=ref(''), modal=ref(), group=ref(''), offset=ref(0), input=ref(), hover=ref(0)
const requested=new URLSearchParams(location.search).get('src')
const embedded=['wechat','android','ios','harmony'].includes(requested)
const source=embedded?requested:(matchMedia('(pointer:coarse)').matches?'mobile':'pc')
const ops=computed(()=>!embedded&&route.value==='#ops')
const requestId=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('')
let retry
let timer,poll
function notify(msg){toast.value=msg;clearTimeout(timer);timer=setTimeout(()=>toast.value='',3000)}
async function api(url,data){
 const res=await fetch('/api'+url,data===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
 const body=await res.json()
 if(!res.ok){if(res.status===401)home.value.admin=false;throw Error(body.error||'操作失败，请重试')}
 return body
}
async function reload(){try{const h=await api('/home');home.value=h;error.value=''}catch(e){error.value=e.message}}
function routeTo(){route.value=location.hash;reload();window.scrollTo(0,0)}
onMounted(()=>{reload();window.addEventListener('hashchange',routeTo);poll=setInterval(()=>{if(!ops.value&&current.value&&!busy.value&&!document.hidden)reload()},6000)})
onBeforeUnmount(()=>{clearInterval(poll);window.removeEventListener('hashchange',routeTo)})
const cats=[['充值',Wallet,'#3477f5','#e7f0ff'],['会员时长',Clock3,'#7354ef','#eeeaff'],['会员权益',Crown,'#d9890f','#fff2d6'],['云盘文件',Cloud,'#149dad','#e0f7f7'],['播放记录',Clapperboard,'#e56a65','#ffebea'],['下载记录',Download,'#4360dd','#e9edff']]
const popular=computed(()=>{
 const fs=home.value.faqs, order=['PAY-01','DUR-01','FILE-01','BEN-01','PLAY-01','DL-01']
 if(group.value)return fs.filter(v=>v.category===group.value)
 const list=[...order.map(k=>fs.find(q=>q.id===k)).filter(Boolean),...fs.filter(k=>!order.includes(k.id))]
 return list.slice(offset.value).concat(list.slice(0,offset.value)).slice(0,3)
})
const turn=computed(()=>home.value.turns.find(t=>t.id===current.value))
const human=computed(()=>turn.value?.replies.filter(r=>r.author==='human')||[])
const activeAnswer=computed(()=>turn.value?.replies.find(r=>r.knowledgeId===selected.value))
function update(t){const rest=home.value.turns.filter(v=>v.id!==t.id);home.value.turns=[t,...rest].sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt));current.value=t.id}
async function act(fn){if(busy.value)return;busy.value=true;try{await fn()}catch(e){notify(e.message)}finally{busy.value=false}}
function send(q){const query=q.trim();if(!query){input.value?.focus();return}
 if(!home.value.faqs.length){notify('请等待页面加载完成后重试');return}
 act(async()=>{if(retry?.query!==query)retry={query,source,clientId:requestId()};const t=await api('/ask',retry);retry=null;update(t);selected.value=t.replies[0]?.knowledgeId||'';message.value='';window.scrollTo(0,0)})}
function choose(c){if(selected.value===c.id){selected.value='';return}
 if(turn.value.replies.some(r=>r.knowledgeId===c.id)){selected.value=c.id;return}
 act(async()=>{update(await api('/choose',{turnId:current.value,id:c.id}));selected.value=c.id})}
function feedback(r,patch){act(async()=>{update(await api('/feedback',{turnId:current.value,replyId:r.id,stars:r.stars,resolved:r.resolved,...patch}));notify('已记录你的反馈，谢谢！')})}
function transfer(){act(async()=>{update(await api('/handoff',{turnId:current.value}));notify('已进入人工处理队列')})}
function openHistory(){if(typeof modal.value.showModal==='function')modal.value.showModal();else modal.value.setAttribute('open','')}
function closeHistory(){if(typeof modal.value.close==='function')modal.value.close();else modal.value.removeAttribute('open')}
function history(t){current.value=t.id;const replies=t.replies.filter(r=>r.author==='ai');selected.value=replies[replies.length-1]?.knowledgeId||'';closeHistory();window.scrollTo(0,0)}
function start(){current.value='';group.value='';selected.value='';offset.value=0;window.scrollTo(0,0)}
async function login(){act(async()=>{await api('/login',{password:password.value});password.value='';await reload()})}
async function logout(){await api('/logout',{});home.value.admin=false;location.hash=''}
function chooseGroup(g){group.value=group.value===g?'':g;offset.value=0}
const date=d=>new Date(d).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})
</script>
<template>
<header class="topbar"><div class="top-inner">
 <a class="brand" href="#" @click="start"><span class="mark"><MessageCircleMore :size="24" :stroke-width="2.3"/></span>云答<span class="title-split"></span><span class="product">{{ops?'运营工作台':'智能客服'}}</span></a>
 <div class="tools">
 <button v-if="!ops" @click="openHistory"><History :size="17"/>咨询记录</button>
 <a v-if="!ops&&!embedded&&(home.demo||home.admin)" href="#ops"><PanelsTopLeft :size="17"/>运营后台</a>
 <a v-if="ops" href="#"><ArrowLeft :size="17"/>用户端</a>
 <button v-if="ops&&home.admin&&!home.demo" @click="logout"><LogOut :size="16"/>退出</button>
 </div>
</div></header>
<div class="notice" role="status" v-if="toast">{{toast}}</div>
<div v-if="error" class="notice error">{{error}} <button @click="reload">重试</button></div>
<template v-if="ops">
 <Admin v-if="home.admin" :api="api" :notify="notify"/>
 <form v-else class="loginbox" @submit.prevent="login"><span class="mark"><ShieldCheck/></span><h2>登录运营工作台</h2><input aria-label="运营口令" v-model="password" type="password" autocomplete="current-password" placeholder="请输入运营口令" required/><button type="submit">登录</button></form>
</template>
<main v-else class="customer">
<div class="shell" :class="{conversation:turn}">
<template v-if="!turn">
 <section class="welcome">
  <div><div class="status"><i></i>在线服务</div><h1>你好，我是<span>小云</span></h1><p>选择问题类型，或直接描述你遇到的问题。</p></div>
  <img :src="bot" alt="小云客服">
 </section>
 <div class="cats">
  <button v-for="c in cats" :key="c[0]" :aria-pressed="group===c[0]" @click="chooseGroup(c[0])">
   <span :style="{color:c[2],backgroundColor:c[3]}"><component :is="c[1]" :size="23" :stroke-width="2"/></span>{{c[0]}}
  </button>
 </div>
 <section class="faq box">
  <div class="rowtitle"><h2><Flame v-if="!group" color="#ff7849" fill="#ffdfc8" :size="20"/>{{group?group+'常见问题':'热门问题'}}</h2>
   <button v-if="!group" @click="offset=(offset+3)%Math.max(1,home.faqs.length)"><RefreshCw :size="15"/>换一批</button>
   <button v-else @click="chooseGroup(group)"><ArrowLeft :size="15"/>全部分类</button>
  </div>
  <button v-for="(f,i) in popular" class="faqline" :key="f.id" @click="send(f.question)"><span class="num">{{i+1}}</span>{{f.question}}<ChevronRight :size="17"/></button>
  <p class="empty" v-if="!popular.length">暂时没有可展示的问题，可直接在下方提问。</p>
 </section>
</template>
<template v-else>
 <div class="rowtitle actions"><button @click="start"><ArrowLeft :size="17"/>返回首页</button><button @click="start"><Plus :size="17"/>新咨询</button></div>
 <p class="mine">{{turn.query}}</p>
 <div class="assistant-title"><img :src="bot" alt="">小云<span>智能客服</span></div>
 <section class="box results">
  <h2>{{turn.ambiguous?'你想问的是哪一个？':'猜你想问'}}</h2>
  <p v-if="turn.ambiguous">还不能确定你的意思，选择接近的问题查看解答。</p>
  <article v-for="(c,i) in turn.choices" :key="c.id" :class="{chosen:selected===c.id}">
   <button class="faqline" :aria-expanded="selected===c.id" @click="choose(c)"><span class="num">{{i+1}}</span>{{c.question}}<ChevronDown :size="18"/></button>
   <div v-if="selected===c.id&&activeAnswer" class="reply"><div class="answer">{{activeAnswer.answer}}</div>
    <div class="ratings">
     <div class="stars" @mouseleave="hover=0"><span>评价回复</span><button v-for="n in 5" :key="n" :aria-label="n+' 星'" :aria-pressed="activeAnswer.stars===n" @mouseenter="hover=n" @click="feedback(activeAnswer,{stars:n})"><Star :size="18" :class="{yellow:n<=(hover||activeAnswer.stars)}"/></button></div>
     <div class="resolve"><button v-for="yes in [true,false]" :key="String(yes)" :aria-pressed="activeAnswer.resolved===yes" @click="feedback(activeAnswer,{resolved:yes})"><component :is="yes?ThumbsUp:ThumbsDown" :size="14"/>{{yes?'已解决':'未解决'}}</button></div>
    </div>
   </div>
  </article>
  <div class="humanline"><span>{{turn.handoff?'已转人工，回复会显示在本页和咨询记录中。':'都不符合？可以补充问题或联系人工客服。'}}</span><button @click="transfer" :disabled="turn.handoff"><Headphones :size="16"/>{{turn.handoff?'等待回复':'转人工'}}</button></div>
 </section>
 <section v-for="r in human" class="box human-box" :key="r.id"><h2><Headphones :size="18"/>人工客服</h2><div class="answer">{{r.answer}}</div>
 <div class="ratings"><div class="stars"><span>评价回复</span><button v-for="n in 5" :key="n" :aria-label="n+' 星'" @click="feedback(r,{stars:n})"><Star :size="18" :class="{yellow:n<=r.stars}"/></button></div>
 <div class="resolve"><button v-for="b in [true,false]" :key="String(b)" :aria-pressed="r.resolved===b" @click="feedback(r,{resolved:b})">{{b?'已解决':'未解决'}}</button></div></div></section>
</template>
<form class="write" @submit.prevent="send(message)">
 <textarea ref="input" aria-label="输入问题" v-model="message" rows="2" maxlength="500" placeholder="请输入你的问题，例如「会员还剩多少天？」" @keydown.enter.exact="e=>{if(!e.isComposing){e.preventDefault();send(message)}}"></textarea>
 <div><span>Enter 发送，Shift + Enter 换行</span><button :aria-label="busy?'正在处理':'发送问题'" :disabled="busy" type="submit"><LoaderCircle v-if="busy" :size="20" class="rotate"/><ArrowUp v-else :size="22" :stroke-width="2.5"/></button></div>
</form>
<div class="safe"><ShieldCheck :size="14"/>请勿发送密码、验证码或私人文件。<span v-if="home.demo">本机演示 · {{home.mode==='local'?'本地检索':'云端检索'}}</span></div>
</div>
<dialog class="history" ref="modal"><div class="rowtitle"><h2>咨询记录</h2><button aria-label="关闭" @click="closeHistory"><X :size="20"/></button></div>
 <p v-if="!home.turns.length" class="empty">暂无咨询记录。提问后可以在这里查看回复。</p>
 <button v-for="t in home.turns" :key="t.id" class="past" @click="history(t)"><span>{{t.query}}</span><small>{{t.handoff?'等待人工回复 · ':''}}{{date(t.createdAt)}}</small></button>
</dialog>
</main>
</template>
