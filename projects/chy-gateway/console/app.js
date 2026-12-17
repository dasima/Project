"use strict";
const $ = s => document.querySelector(s);
const root = $("#root"), dialog = $("#dialog");
const session = $('meta[name="chy-session"]').content;
const sampleQuestions = ["用一句话解释什么是 API 网关。","帮我算一下，收入 100 元、成本 65 元，毛利率是多少？","为什么流式响应适合长文本？"];
const sampleAnswers = ["API 网关是应用访问后端服务的统一入口，负责校验身份、分配请求、限制流量并记录用量。","毛利是 100 − 65 = 35 元。毛利率等于毛利除以收入，即 35 ÷ 100 × 100% = 35%。","流式响应会在生成过程中逐段返回文本。用户可以先读开头，无需等待整篇内容生成完毕，也可以在中途停止。"];
const names = {
 "gpt-6.3-astra":"GPT-6.3 Astra", "claude-opus-5-5":"Claude Opus 5.5", "deepseek-v4-pro":"DeepSeek V4 Pro",
 "qwen4-max":"Qwen4 Max", "minimax-m4":"MiniMax M4", "grok-4.6":"Grok 4.6",
 "gpt-6.2-astra":"GPT-6.2 Astra", "claude-sonnet-5-5":"Claude Sonnet 5.5", "deepseek-flash":"DeepSeek Flash",
 "qwen3.7-plus":"Qwen3.7 Plus", "minimax-m4-highspeed":"MiniMax M4 Highspeed",
 "gpt-6.2-sol":"GPT-6.2 Sol", "claude-haiku-5-5":"Claude Haiku 5.5",
 "qwen3.8-flash":"Qwen3.8 Flash", "minimax-m3.1-flash":"MiniMax M3.1 Flash"
};
// Display metadata only. The selected public ID is always sent unchanged.
const modelFamilies = new Map([
 ["gpt","OpenAI"], ["claude","Anthropic"], ["deepseek","DeepSeek"],
 ["qwen","通义千问"], ["minimax","MiniMax"], ["grok","xAI"]
]);
const providerOrder = [...modelFamilies.values(),"chy"];
const navigation = {chat:["对话","MessageSquare"],models:["模型广场","Boxes"],play:["API 调试台","SquareTerminal"],keys:["API 密钥","KeyRound"],billing:["用量与账单","ReceiptText"],verify:["运营验证","ChartNoAxesCombined"],docs:["接入文档","BookOpen"]};
const state = {mode:"offline",models:[],base:"http://127.0.0.1:8080",choice:"gpt-6.3-astra",stars:new Set(),filter:"全部模型",view:"grid",query:"",history:[],balance:null,report:null,keys:[],prompt:sampleQuestions[0],max:256,stream:true,protocol:"chat"};
try { state.stars = new Set(JSON.parse(localStorage.getItem("chy-stars")||"[]")); } catch {}
function esc(v) {return String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
function icon(name,size=18) {return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${glyphs[name]||""}</svg>`;}
function money(n) {return n==null?"—":"¥"+(n/1e6).toLocaleString("zh-CN",{minimumFractionDigits:2,maximumFractionDigits:6});}
function cost(m,dir) {return '¥'+(m[dir+"_per_million_micro"]/1e6).toLocaleString("zh-CN",{maximumFractionDigits:6});}
function vendor(id){
 const family=String(id).toLowerCase().replace(/^chy-/,"").match(/^[a-z]+/)?.[0];
 return modelFamilies.get(family)||"chy";
}
function nameOf(id){return Object.hasOwn(names,id)?names[id]:id;}
function matchesModel(id,query){
 return [id,nameOf(id),vendor(id)].join(" ").toLowerCase().includes(query.trim().toLowerCase());
}
function logo(id){const v=vendor(id);return `<div class="logo ${v}">${marks[v]||icon("Box")}</div>`;}
function brand(m){return `<div class="provider">${logo(m.id)}<div><h2>${esc(nameOf(m.id))}</h2><small>${vendor(m.id)}</small></div></div>`;}
function showTitle(title,note,actions=""){return `<div class="page-head"><div><h1>${title}</h1><p>${note}</p></div>${actions}</div>`;}
function modal(title,body){dialog.innerHTML=`<div class="line"><h2>${esc(title)}</h2><button class="icon-btn" data-action="close" aria-label="关闭">${icon('X')}</button></div>${body}`;dialog.showModal();}
let toastTimer;
function toast(text){clearTimeout(toastTimer);$("#toast").textContent=text;toastTimer=setTimeout(()=>$("#toast").textContent="",3000);}
function wait(ms){return new Promise(ok=>setTimeout(ok,ms));}
async function copy(text,b){
 try {await navigator.clipboard.writeText(text);}
 catch {const t=document.createElement("textarea");t.value=text;(dialog.open?dialog:document.body).appendChild(t);t.select();const ok=document.execCommand("copy");t.remove();if(!ok){toast("请手动选择并复制");return;}}
 if (dialog.open && b){const old=b.innerHTML;b.textContent="已复制";setTimeout(()=>b.innerHTML=old,1200);} else toast("已复制到剪贴板");
}
async function request(path,opts={}) {
 const r=await fetch(path,{...opts,headers:{"X-Chy-Console":session,"Content-Type":"application/json"},redirect:"error"});
 if(!r.ok){
  const data=await r.json().catch(()=>({}));
  const error=new Error(data.error?.message||data.error||"请求失败 HTTP "+r.status);
  error.status=r.status;
  error.requestId=r.headers.get("X-Request-Id");
  throw error;
 }
 return r;
}
async function api(path,opts={}){const r=await request(path,opts);return r.status===204?null:r.json();}
function refreshBalance(){
 if($("#chatBalance")) $("#chatBalance").textContent=money(state.balance?.available_micro);
 $("#wallet").innerHTML=`<div class="row">${icon("Wallet",16)}可用余额<span class="fill"></span>${icon("ChevronRight",14)}</div><strong>${money(state.balance?.available_micro)}</strong>`;
}
async function balance(){if(state.mode!=="offline")state.balance=await api("/v1/balance");refreshBalance();}
function go(page){document.body.classList.remove("opened");if(location.hash==="#"+page)render();else location.hash=page;}
function setNav(){
 $("#nav").innerHTML=`<a class="nav-item back-chat" href="#chat" data-page="chat">${icon("ArrowLeft",17)}返回聊天</a>`+
 [["开发",["models","play","keys"]],["运营",["billing","verify"]],["帮助",["docs"]]].map(([group,items])=>`<section><div class="nav-title">${group}</div>${items.map(key=>`<a class="nav-item" href="#${key}" data-page="${key}">${icon(navigation[key][1],18)}${navigation[key][0]}</a>`).join("")}</section>`).join("");
 $("#toggle").innerHTML=icon("PanelLeft",18);$("#chev").innerHTML=icon("ChevronRight",14);$(".expand").innerHTML=icon("ChevronsUpDown",16);
 $("#help").innerHTML=icon("BookOpen",16)+"接入文档";
 const live=state.mode==="live", off=state.mode==="offline";
 $("#project").textContent=live?"授权项目":off?"离线预览":"本地项目";
 $("#workspaceMode").textContent=live?"API Gateway":off?"Local Preview":"Local Demo";
 $("#environment").innerHTML=`<i></i>${live?"真实网关 · 计费":off?"离线预览":"本地模拟"}`;
 $("#environment").classList.toggle("warning",live);
 refreshBalance();
}
function landscape(){
 // Two families of contour lines form a continuous topographic surface.
 let paths="";
 for(let j=0;j<56;j++){
  const t=j/55;
  let d="";
  for(let x=0;x<=740;x+=4){
   const y=128+64*t+Math.cos(x*.013+t*2.5)*21-100*Math.exp(-(((x-350-157*t)/105)**2))*(1-.38*t)-105*Math.exp(-(((x-698+80*t)/135)**2))*(.5+.8*t);
   d+=(x===0?"M":"L")+x+" "+y.toFixed(1);
  }
  paths+=`<path d="${d}" opacity="${.86-t*.43}"/>`;
 }
 return `<svg class="art" viewBox="0 0 740 168" preserveAspectRatio="none" aria-hidden="true">
 <defs><linearGradient id="ink"><stop stop-color="#8e78fc" stop-opacity="0"/><stop offset=".28" stop-color="#9882ff"/><stop offset=".64" stop-color="#5433cf"/><stop offset="1" stop-color="#8878ff"/></linearGradient>
 <radialGradient id="orb" cx=".31" cy=".22" r=".8"><stop stop-color="#fff"/><stop offset=".23" stop-color="#d2c8ff"/><stop offset=".72" stop-color="#9283ef"/><stop offset="1" stop-color="#6152d4"/></radialGradient>
 <pattern id="dots" width="15" height="15" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r=".9" fill="#7963dd" opacity=".24"/></pattern></defs>
 <rect x="140" width="600" height="168" fill="url(#dots)"/>
 <circle cx="540" cy="58" r="39" fill="url(#orb)"/><circle cx="316" cy="35" r="7" fill="url(#orb)"/>
 <g fill="none" stroke="url(#ink)" stroke-width="1.05">${paths}</g>
 <g fill="#7e68ec" stroke="white" stroke-width="2"><circle cx="249" cy="99" r="4"/><circle cx="456" cy="109" r="5"/><circle cx="628" cy="60" r="4"/></g></svg>`;
}
function modelCard(m,list){
 const id=esc(m.id),starred=state.stars.has(m.id),size=m.context_limit%1024?m.context_limit:m.context_limit/1024+"K";
 const star=`<button class="icon-btn star ${starred?"marked":""}" data-star="${id}" aria-label="${starred?"取消收藏":"收藏"} ${id}" title="${starred?"取消收藏":"收藏"}">${icon("Star",17)}</button>`;
 const copyId=`<button class="icon-btn" title="复制模型 ID" aria-label="复制 ${id}" data-copy="${id}">${icon("Copy",13)}</button>`;
 const test=`<button class="btn" data-play="${id}">${icon("Play",13)}调试</button>`;
 const chat=`<button class="btn chat-start" data-converse="${id}">${icon("MessageSquare",14)}聊天</button>`;
 const code=`<button class="link" data-example="${id}">${icon("CodeXml",16)}API 示例</button>`;
 if(list)return `<tr><td>${brand(m)}</td><td>${id} ${copyId}</td><td>${size}</td><td>${cost(m,"input")}</td><td>${cost(m,"output")}</td><td><div class="row">${star}${code}${test}${chat}</div></td></tr>`;
 return `<article class="card"><div class="card-head">${brand(m)}${star}</div><div class="id">${id}${copyId}</div>
 <div class="tags"><span>${size} 上下文</span><span>流式输出</span>${vendor(m.id)==="Anthropic"?"<span>Messages</span>":""}</div>
 <div class="price">${["input","output"].map((d,i)=>`<div><span class="label">${i?"输出":"输入"}价格</span><div><b>${cost(m,d)}</b><small> / 1M</small></div></div>`).join("")}</div>
 <div class="card-foot">${code}<div class="row">${test}${chat}</div></div></article>`;
}
function catalog(){
 root.innerHTML=`<section class="hero"><div><h1>模型广场</h1><p>${state.mode==="live"?"以下为项目已授权的模型，价格按每百万 Token 展示。":"本地模拟模型 · 示例价格按每百万 Token 展示，不产生真实费用。"}</p>
 <button class="link" data-nav="play">打开调试台 ${icon("ArrowUpRight",15)}</button></div>${landscape()}</section>
 <div class="tools"><div class="chips" id="filters"></div><div class="row tools-right"><label class="search">${icon("Search",16)}<input type="search" id="search" placeholder="搜索模型" aria-label="搜索模型" value="${esc(state.query)}"><kbd>/</kbd></label>
 <div class="switcher">${["grid","list"].map((v,i)=>`<button data-view="${v}" class="icon-btn" aria-label="${i?"列表":"网格"}视图">${icon(i?"List":"LayoutGrid",16)}</button>`).join("")}</div></div></div>
 <div id="catalog"></div>`;
 $("#search").oninput=e=>{state.query=e.target.value;filterModels();};
 filterModels();
}
function filterModels(){
 const chosen=state.filter;
 const matches=(m,f)=>f==="全部模型" || (f==="收藏"?state.stars.has(m.id):vendor(m.id)===f);
 const shown=state.models.filter(m=>matches(m,chosen)&&matchesModel(m.id,state.query));
 $("#filters").innerHTML=["全部模型",...new Set(state.models.map(m=>vendor(m.id))),"收藏"].map(f=>`<button class="${chosen===f?"chosen":""}" data-filter="${f}">${f==="收藏"?icon("Star",15):""}${f}${f==="全部模型"?`<span>${state.models.length}</span>`:""}</button>`).join("");
 document.querySelectorAll("[data-view]").forEach(b=>b.classList.toggle("chosen",b.dataset.view===state.view));
 const list=state.view==="list", html=shown.map(m=>modelCard(m,list)).join("");
 $("#catalog").innerHTML=!shown.length?`<div class="empty">${icon("Search",30)}${chosen==="收藏"?"暂无匹配的收藏，点模型右上角的星标即可收藏。":"暂时没有匹配的模型。"}<br><button data-action="clear" class="btn">查看全部模型</button></div>`:
 list?`<div class="panel table-wrap"><table><thead><tr><th>模型</th><th>模型 ID</th><th>上下文</th><th>输入 / 1M</th><th>输出 / 1M</th><th>操作</th></tr></thead><tbody>${html}</tbody></table></div>`:`<div class="grid">${html}</div>`;
}

function options(){return state.models.map(m=>`<option value="${esc(m.id)}" ${m.id===state.choice?"selected":""}>${esc(nameOf(m.id))}</option>`).join("");}
function example(id,protocol="chat"){
 const endpoint=protocol==="messages"?"/v1/messages":"/v1/chat/completions";
 const body={model:id,messages:[{role:"user",content:sampleQuestions[0]}],max_tokens:256,stream:true};
 return `curl -N '${state.base}${endpoint}' \\
  -H "Authorization: Bearer $CHY_PROJECT_KEY" \\
  -H "Idempotency-Key: $(uuidgen)" \\
${protocol==="messages"?"  -H 'anthropic-version: 2023-06-01' \\\n":""}  -H 'Content-Type: application/json' \\
  --data '${JSON.stringify(body).replaceAll("'","'\\''")}'`;
}
function codeDialog(id,protocol="chat"){
 const code=example(id,protocol);
 modal("API 示例",`<p>${esc(nameOf(id))} · ${protocol==="chat"?"Chat Completions":"Messages"} · Bash</p><pre>${esc(code)}</pre><p>请先设置 CHY_PROJECT_KEY。每次新调用使用新的幂等键。${state.mode==="offline"?"离线预览只展示示例，执行前需启动本地网关。":""}</p><div class="row actions"><button class="btn" data-copy="${esc(code)}">${icon("Copy",15)}复制代码</button><button class="btn primary" data-play="${esc(id)}">打开调试台</button></div>`);
}
function playground(){
 const m=state.models.find(m=>m.id===state.choice);
 if(!m){root.innerHTML='<div class="empty">当前项目没有可调试的模型。</div>';return;}
 const native=vendor(m.id)==="Anthropic";
 if(!native)state.protocol="chat";
 state.max=Math.min(state.max,m.max_output_tokens);
 root.innerHTML=showTitle("API 调试台",state.mode==="live"?"此项目连接真实网关，发送请求会按项目价格计费。":state.mode==="offline"?"浏览器预览使用本地示例回答，账单仅在本页模拟。":"请求经过本地网关和结算服务，回答来自预设样本。",`<button class="btn" data-example="${esc(m.id)}">${icon("CodeXml",16)}API 示例</button>`)+
 `<div class="workbench"><form class="panel pad editor" id="requestForm"><h2>请求参数</h2>
 <label class="field">模型<select id="modelSelect">${options()}</select></label>
 <div class="row"><label class="field fill">接口协议<select id="protocol"><option value="chat">Chat Completions</option>${native?`<option value="messages" ${state.protocol==="messages"?"selected":""}>Messages</option>`:""}</select></label>
 <label class="field">最大输出 Token<input id="maxTokens" type="number" required min="1" max="${m.max_output_tokens}" value="${state.max}"></label></div>
 <label class="field">用户消息<textarea id="prompt" maxlength="100000" required rows="5" placeholder="输入要发送给模型的内容…">${esc(state.prompt)}</textarea></label>
 <div class="tags">${["解释 API 网关","计算毛利率","流式响应"].map((s,i)=>`<button type="button" data-sample="${i}">${s}</button>`).join("")}</div>
 <div class="row line"><label class="row"><input id="stream" type="checkbox" ${state.stream?"checked":""}>流式响应</label><button id="send" class="btn primary" type="submit">${icon("Send",16)}发送请求</button></div>
 </form><section class="panel pad"><div class="line"><h2>模型响应</h2><button class="icon-btn" disabled id="copyResult" title="复制回答">${icon("Copy",16)}</button></div>${brand(m)}
 <div class="output idle" aria-live="polite" id="answer">${icon("SquareTerminal",32)}发送请求后，在这里查看响应</div>
 <div id="resultInfo"><p class="muted">输入 ${cost(m,"input")}　输出 ${cost(m,"output")}　/ 百万 Token</p></div></section></div>`;
 $("#modelSelect").onchange=e=>{state.choice=e.target.value;playground();};
 $("#protocol").onchange=e=>state.protocol=e.target.value;
 $("#prompt").oninput=e=>state.prompt=e.target.value;
 $("#maxTokens").onchange=e=>state.max=Math.max(1,Math.min(m.max_output_tokens,Math.trunc(Number(e.target.value)||256)));
 $("#stream").onchange=e=>state.stream=e.target.checked;
 $("#requestForm").onsubmit=e=>{e.preventDefault();if(state.abort)state.abort.abort();else send(m);};
}
function detail(row){
 return `<div class="details"><div class="line"><span>输入 ${esc(row.input??"—")} · 输出 ${esc(row.output??"—")} Tokens</span><b>${money(row.amount)}</b></div>
 <div class="line"><span class="muted">耗时 ${esc(row.ms)} ms</span><span class="${row.status==="settled"?"positive":"muted"}">${esc(label(row.status))}</span></div>
 <div class="row"><span class="mono muted">${esc(row.id)}</span><button class="icon-btn" title="复制请求编号" data-copy="${esc(row.id)}">${icon("Copy",14)}</button></div></div>`;
}
const label=s=>({settled:"已结算",held:"预留中",pending:"待结算",review:"待复核",released:"已解冻",offline:"预览模拟"}[s]||s);
async function readStream(response,onText){
 const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
 let buf="",done=false;
 while(true){
  const part=await reader.read();if(part.done)break;
  buf+=part.value;
  const lines=buf.split(/\r?\n/);buf=lines.pop();
  for(const line of lines){
   if(!line.startsWith("data:"))continue;
   const raw=line.slice(5).trim();
   if(raw==="[DONE]"){done=true;continue;}
   const x=JSON.parse(raw);
   if(x.error)throw new Error(x.error.message||"流式响应失败");
   if(x.type==="message_stop")done=true;
   onText(x.choices?.[0]?.delta?.content||x.delta?.text||"");
  }
 }
 if(!done)throw new Error("响应中断，未收到结束标记。");
}
async function send(m){
 if (!state.prompt.trim())return toast("请输入用户消息");
 const out=$("#answer"),info=$("#resultInfo"),button=$("#send"),form=$("#requestForm"),copyBtn=$("#copyResult");
 const req={model:m.id,messages:[{role:"user",content:state.prompt}],max_tokens:Number($("#maxTokens").value),stream:state.stream};
 const protocol=state.protocol, ac=new AbortController(),started=performance.now();
 state.abort=ac;out.className="output";out.textContent="";info.textContent="正在请求…";copyBtn.disabled=true;
 form.querySelectorAll("input,textarea,select,button[type=button]").forEach(el=>el.disabled=true);
 button.innerHTML=icon("Square",14)+"停止";
 const row={id:"",model:m.id,when:new Date(),status:"pending"};let text="";
 const append=x=>{text+=x;out.textContent=text;};
 try{
  if(state.mode==="offline"){
   const i=sampleQuestions.indexOf(req.messages[0].content);
   const chars=Array.from("【离线预览】"+(sampleAnswers[i]||"已收到请求。选择下方示例可以查看不同预设回答。")).slice(0,req.max_tokens);
   for(let p=0;p<chars.length;p+=6){ac.signal.throwIfAborted();append(chars.slice(p,p+6).join(""));if(req.stream)await wait(40);}
   ac.signal.throwIfAborted();
   row.id="preview-"+crypto.randomUUID();row.input=Array.from(req.messages[0].content).length;row.output=chars.length;row.status="offline";
   row.amount=Math.ceil((row.input*m.input_per_million_micro+row.output*m.output_per_million_micro)/1e6);
   state.balance.available_micro-=row.amount;state.balance.balance_micro-=row.amount;
  }else{
   const response=await request(protocol==="messages"?"/v1/messages":"/v1/chat/completions",{method:"POST",signal:ac.signal,body:JSON.stringify(req)});
   row.id=response.headers.get("X-Request-Id");
   if(req.stream)await readStream(response,append);
   else{const doc=await response.json();append(doc.choices?.[0]?.message?.content??doc.content?.[0]?.text??"");}
  }
  row.ms=Math.round(performance.now()-started);
  info.textContent="等待结算…";
 }catch(error){
  row.ms=Math.round(performance.now()-started);
  out.textContent=(text?text+"\n\n":"")+(ac.signal.aborted?"已停止接收响应。":error.message);
  info.textContent=row.id?"正在核对请求状态。":"未获得请求编号，请核对账单后再试。";
 }finally{
  button.disabled=true;
  if(row.id){
   state.history.unshift(row);
   if(state.mode!=="offline"){
    try{
     for(let i=0;i<5;i++){
      await wait(430+i*300);
      const bill=await api("/v1/requests/"+row.id);
      Object.assign(row,{status:bill.settlement_status,amount:bill.charged_micro,input:bill.usage?.prompt_tokens,output:bill.usage?.completion_tokens});
      if(!["pending","held"].includes(row.status))break;
     }
     await balance();
    }catch{toast("暂时无法确认结算，请稍后查询账单。");}
   }
   info.innerHTML=detail(row);refreshBalance();
  }
  copyBtn.disabled=!text;copyBtn.onclick=()=>copy(text);
  form.querySelectorAll("input,textarea,select,button").forEach(el=>el.disabled=false);
  button.innerHTML=icon("Send",16)+"发送请求";
  state.abort=null;
 }
}
function metric(title,value){return `<div class="panel metric"><span class="muted">${title}</span><b>${value}</b></div>`;}
async function billing(){
 await balance();
 const local=state.mode==="mock", history=state.history;
 const [usage,ledger]=local?await Promise.all([api("/usage"),api("/ledger")]):[null,null];
 if(page()!=="billing")return;
 const rows=local?ledger.data:history;
 const total=usage?.charged_micro??history.reduce((a,x)=>a+(x.amount??0),0);
 root.innerHTML=showTitle("用量与账单",local?"当前演示项目近 7 天的用量和最近 100 条流水。":state.mode==="offline"?"预览余额和流水仅在本次页面中模拟，刷新后重置。":"余额来自网关，调用明细仅展示本次打开控制台后的请求。",`<button class="btn" data-nav="billing">${icon("RefreshCw",15)}刷新</button>`)+
 `<div class="metrics">${metric("可用余额",money(state.balance.available_micro))}${metric("冻结金额",money(state.balance.held_micro))}${metric("已扣金额",money(total))}${metric("已用 Token",usage?.usage?.total_tokens??history.reduce((a,x)=>a+(x.input||0)+(x.output||0),0))}</div>
 <div class="panel pad"><div class="line"><h2>账单流水</h2><small>人民币 · 元</small></div><br>
 <div class="table-wrap"><table><thead><tr><th>时间</th><th>类型</th><th>请求编号</th><th>金额</th><th>详情</th></tr></thead><tbody>
 ${rows.map((r,i)=>{const amt=local?r.delta_micro:r.amount==null?null:-r.amount;return `<tr><td>${new Date(r.created_at||r.when).toLocaleString("zh-CN",{hour12:false})}</td><td>${local?(r.kind==="charge"?"消费":r.kind==="credit"?"入账":esc(r.kind)):esc(nameOf(r.model))}</td><td class="mono">${esc(r.request_id||r.id||"—")}</td><td class="${amt>0?"positive":""}">${money(amt)}</td><td>${(r.request_id||r.id)?`<button class="link" data-detail="${i}">查看</button>`:"—"}</td></tr>`;}).join("")}</tbody></table></div>${rows.length?"":'<div class="empty">暂无流水，发送一条调试请求后可查看费用。</div>'}</div>`;
 root.querySelectorAll("[data-detail]").forEach(btn=>btn.onclick=async()=>{
  const row=rows[btn.dataset.detail];
  try{
   if(state.mode==="offline")return modal("预览请求",detail(row));
   const q=await api("/v1/requests/"+(row.request_id||row.id));
   modal(nameOf(q.model),detail({id:q.request_id,status:q.settlement_status,input:q.usage?.prompt_tokens,output:q.usage?.completion_tokens,amount:q.charged_micro,ms:history.find(h=>h.id===q.request_id)?.ms??"—"}));
  }catch(e){toast(e.message);}
 });
}

async function keyPage(){
 const local=state.mode==="mock",live=state.mode==="live";
 if(local)state.keys=(await api("/keys")).data;
 if(page()!=="keys")return;
 root.innerHTML=showTitle("API 密钥",local?"演示项目中最近 100 个密钥。新密钥只在创建时完整显示一次。":live?"已通过服务器环境变量连接项目。生产密钥由独立管理服务签发和吊销。":"离线密钥仅演示创建与吊销操作，不能用于实际请求。",live?"":`<button class="btn primary" id="newKey">${icon("Plus",16)}新建密钥</button>`)+
 `<div class="hint">网关地址　<code>${esc(state.base)}/v1</code>　<button class="link" data-copy="${esc(state.base)}/v1">${icon("Copy",14)}复制</button></div><br>`;
 if(live)return;
 root.insertAdjacentHTML("beforeend",`<div class="panel table-wrap"><table><thead><tr><th>名称</th><th>密钥前缀</th><th>创建时间</th><th>状态</th><th>操作</th></tr></thead><tbody>
 ${state.keys.map((k,i)=>`<tr><td>${esc(k.name)}</td><td class="mono">${esc(k.prefix)}••••••••</td><td>${new Date(k.created_at).toLocaleString("zh-CN")}</td><td class="${k.status==="active"?"positive":"muted"}">${k.status==="active"?"可用":"已吊销"}</td><td>${k.key_id==="10000000-0000-4000-8000-000000000004"?"本地默认":k.status==="active"?`<button class="link negative" data-revoke="${i}">吊销</button>`:"—"}</td></tr>`).join("")}
 </tbody></table>${!state.keys.length?'<div class="empty">暂无密钥</div>':""}</div>`);
 $("#newKey").onclick=()=>{
  modal("新建项目密钥",`<form id="newForm"><label class="field">名称<input name="name" maxlength="64" required placeholder="例如，开发环境"></label><p>${local?"演示密钥默认有效期 90 天。":"仅模拟本次操作，刷新页面即失效。"}</p><div class="row actions"><button type="button" class="btn" data-action="close">取消</button><button class="btn primary">创建密钥</button></div></form>`);
  $("#newForm").onsubmit=async e=>{
   e.preventDefault();const name=e.target.elements.name.value.trim();if(!name)return;
   e.submitter.disabled=true;
   try{
    const key=local?await api("/keys",{method:"POST",body:JSON.stringify({name})}):{name,key_id:crypto.randomUUID(),secret:"preview_"+crypto.randomUUID(),created_at:new Date(),status:"active"};
    if(!local){const {secret,...meta}=key;state.keys.unshift({...meta,prefix:secret.slice(0,12)});}
    modal("密钥已创建",`<p>请现在保存，关闭后将无法再次查看完整内容。</p><pre>${esc(key.secret)}</pre><div class="row actions"><button class="btn" data-copy="${esc(key.secret)}">复制密钥</button><button class="btn primary" data-action="close">完成</button></div>`);
    await keyPage();
   }catch(err){modal("创建失败",`<p>${esc(err.message)}</p>`);}
  };
 };
 root.querySelectorAll("[data-revoke]").forEach(b=>b.onclick=()=>{
  const key=state.keys[b.dataset.revoke];
  modal("吊销密钥",`<p>确认吊销「${esc(key.name)}」？使用该密钥的应用将无法继续调用。</p><div class="row actions"><button class="btn" data-action="close">取消</button><button class="btn danger" id="revoke">确认吊销</button></div>`);
  $("#revoke").onclick=async e=>{e.currentTarget.disabled=true;try{if(local)await api("/keys/"+key.key_id,{method:"DELETE"});else key.status="revoked";dialog.close();await keyPage();toast("密钥已吊销");}catch(err){modal("操作失败",`<p>${esc(err.message)}</p>`);}};
 });
}
function docs(){
 const txt=example(state.choice);
 root.innerHTML=showTitle("接入文档","项目密钥、请求示例与结算查询")+
 `<article class="panel pad docs"><h2>1　连接项目</h2><p>网关地址为 <code>${esc(state.base)}</code>。将项目密钥写入应用的 CHY_PROJECT_KEY 环境变量，在请求中附带 Bearer 身份凭据。供应商密钥只在服务端使用。</p>
 <p>通过 <code>GET /v1/models</code> 查询授权模型。当前页面使用项目提供的模型 ID。${state.mode==="live"?"实际调用按项目价格结算。":"本地模拟使用示例费率，离线文件不会发出请求。"}</p>
 <div class="line"><h2>2　发起请求</h2><button class="btn" data-copy="${esc(txt)}">${icon("Copy",14)}复制 Bash 示例</button></div><pre>${esc(txt)}</pre>
 <p>每个独立的生成请求都需要唯一的 Idempotency-Key。脚本示例需要 uuidgen。Claude 也可在调试台选择 Messages 协议。流式响应缺少结束标记时，先确认请求状态，再决定是否重试。</p>
 <h2>3　查询用量与余额</h2><p>保存响应头 X-Request-Id，调用 <code>GET /v1/requests/{request_id}</code> 查询结算状态。<code>settled</code> 表示已完成扣费。<code>GET /v1/balance</code> 返回项目余额和冻结金额，100 万微元等于 1 元。</p>
 <button class="btn primary" data-nav="play">进入调试台 ${icon("ArrowRight",15)}</button></article>`;
}
function page(){const p=location.hash.slice(1);return Object.hasOwn(navigation,p)?p:"chat";}
async function render(){
 const key=page();
 document.body.classList.toggle("chat-mode",key==="chat");
 if(key!=="chat") chatWorkspace.hide();
 document.body.classList.remove("opened");dialog.close();
 document.querySelectorAll("[data-page]").forEach(el=>el.classList.toggle("active",el.dataset.page===key));
 $("#current").textContent=navigation[key][0];document.title=navigation[key][0]+" · chy 开发者平台";
 root.innerHTML="";window.scrollTo(0,0);
 try{await ({chat:chatWorkspace.show,models:catalog,play:playground,keys:keyPage,billing,verify:()=>renderVerify(root),docs})[key]();}
 catch(err){root.innerHTML=`<div class="empty">${esc(err.message)}<br><button class="btn" data-nav="${key}">重试</button></div>`;}
}
function bind(){
 $("#toggle").onclick=()=>document.body.classList.toggle(innerWidth<=890?"opened":"collapsed");
 $("#overlay").onclick=()=>document.body.classList.remove("opened");
 dialog.onclose=()=>{if(!dialog.open)dialog.innerHTML="";};
 document.addEventListener("keydown",e=>{
  if(e.key==="Escape")document.body.classList.remove("opened");
  if(e.key==="/"&&$("#search")&&!dialog.open&&document.activeElement!==$("#search")){e.preventDefault();$("#search").focus();}
 });
 document.addEventListener("click",e=>{
  const b=e.target.closest("button,a");if(!b)return;
  const d=b.dataset;
  if(d.page)document.body.classList.remove("opened");
  if(d.nav)go(d.nav);
  if(d.copy)copy(d.copy,b);
  if(d.action==="close")dialog.close();
  if(d.action==="clear"){state.query="";state.filter="全部模型";catalog();}
  if(d.action==="connection")modal("当前连接",`<p>${state.mode==="offline"?"离线预览在浏览器中执行，使用内置示例回复和已保存的本地验证报告。启动完整服务后可以实际核对数据库流水。":state.mode==="mock"?"已连接本机网关，启用模拟模型与开发钱包。调用会写入本地账本，不会发往供应商。":"已连接真实计费项目，凭据由本机服务持有。"}</p><p>${state.mode==="offline"?"":esc(state.base)}</p><div class="row actions"><button class="btn" data-nav="docs">接入文档</button><button class="btn primary" data-action="close">知道了</button></div>`);
  if(d.filter){state.filter=d.filter;filterModels();}
  if(d.view){state.view=d.view;filterModels();}
  if(d.star){if(state.stars.has(d.star))state.stars.delete(d.star);else state.stars.add(d.star);try{localStorage.setItem("chy-stars",JSON.stringify([...state.stars]));}catch{}filterModels();}
  if(d.play){state.choice=d.play;dialog.close();go("play");}
  if(d.converse) chatWorkspace.newChat(d.converse);
  if(d.example)codeDialog(d.example,page()==="play"?state.protocol:"chat");
  if(d.sample!=null)$("#prompt").value=state.prompt=sampleQuestions[Number(d.sample)];
 });
 window.addEventListener("hashchange",render);
}
async function start(){
 try{
  if(window.previewData){
   state.report=window.previewData.report;state.models=window.previewData.models;
   state.balance={balance_micro:100000000,available_micro:100000000,held_micro:0};
  }else{
   Object.assign(state,await api("/session"));
   const [catalog,wallet,report]=await Promise.all([api("/v1/models"),api("/v1/balance"),state.mode==="mock"?api("/sample"):null]);
   state.models=catalog.data;state.balance=wallet;state.report=report;
  }
  const order=Object.keys(names);
  state.models=state.models.filter(m=>m.id!=="chy-mock").sort((a,b)=>(order.indexOf(a.id)===-1?999:order.indexOf(a.id))-(order.indexOf(b.id)===-1?999:order.indexOf(b.id)));
  state.choice=state.models[0]?.id||"gpt-6.3-astra";
  setNav();bind();chatWorkspace.init();await render();
 }catch(e){
  root.innerHTML=`<div class="empty"><h2>网关未连接</h2><p>${esc(e.message)}</p><p>请确认本地网关已运行，或使用独立的离线预览文件。</p><button class="btn" id="retry">重新连接</button></div>`;
  $("#retry").onclick=()=>location.reload();
 }
}
start();
