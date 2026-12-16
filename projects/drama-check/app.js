(function(){
  'use strict';
  const $ = s => document.querySelector(s);
  const key = $('meta[name=desktop]').content;
  const desktop = key !== 'offline' && location.origin === 'http://127.0.0.1:18672';
  const fileStore = 'juchacha.local.v1';
  const D = window.DramaRecords, F = window.DramaFlow;
  const esc = val => String(val??'').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const icons = {
    help:'<circle cx="12" cy="12" r="9"/><path d="M9 9a3 3 0 1 1 4.5 2.6c-1.3.7-1.5 1-1.5 2.1M12 17h.01"/>',
    film:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4m10 0h4M3 15h4m10 0h4"/>',
    shield:'<path d="M12 2 3.8 5.5v6c0 4.6 4 8.7 8.2 10.5 4.2-1.8 8.2-5.9 8.2-10.5v-6zM8.5 12l2.3 2.3 4.9-5"/>',
    plus:'<path d="M12 5v14M5 12h14"/>',
    text:'<path d="M5 3h10l4 4v14H5zM9 8h2m-2 4h6m-6 4h6"/>',
    layers:'<path d="m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5"/>',
    database:'<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/>',
    info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.2"/>',
    spark:'<path d="M10 4c.6 5.7 2.3 7.4 8 8-5.7.6-7.4 2.3-8 8-.6-5.7-2.3-7.4-8-8 5.7-.6 7.4-2.3 8-8ZM19 2v6m-3-3h6m-3 11v4m-2-2h4"/>',
    lock:'<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 4v3"/>',
    external:'<path d="M14 4h6v6m0-6L10 14M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5"/>',
    search:'<circle cx="10.7" cy="10.7" r="7.4"/><path d="m16.3 16.3 4.3 4.3"/>',
    x:'<path d="m6 6 12 12M6 18 18 6"/>',
    arrow:'<path d="M5 12h14m-6-6 6 6-6 6"/>',
    right:'<path d="m9 5 7 7-7 7"/>',
    edit:'<path d="m4 16-1 5 5-1L21 7l-4-4L4 16zM14 6l4 4"/>',
    incoming:'<path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5"/>',
    upload:'<path d="M12 16V4m-5 5 5-5 5 5M4 15v5h16v-5"/>',
    repeat:'<path d="M20 11a8 8 0 0 0-14-4L4 9m0-5v5h5m-5 4a8 8 0 0 0 14 4l2-2m0 5v-5h-5"/>',
    time:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l4 2"/>',
    bin:'<path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7"/>'
  };
  const icon = name => `<svg aria-hidden="true" class="icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</svg>`;
  document.querySelectorAll('i[data-icon]').forEach(e=>e.outerHTML=icon(e.dataset.icon));
  const btn = (label,action,style='outline',symbol='',attrs='') => `<button type="button" class="${style}" data-action="${action}" ${attrs}>${symbol?icon(symbol):''}${label}</button>`;
  const sample = [
    {title:'海风寄来一封信',aliases:['海岛来信'],synopsis:'摄影师林夏辞职回乡，接手外婆留下的海岛照相馆，修复老照片时发现一封失落的信。',owner:'虚构海湾工作室',status:'protected',source:'模拟提审提示「该剧目已开启版权保护」',checkedAt:'2026-01-10'},
    {title:'外婆的老相馆',aliases:[],synopsis:'女主离职后回到家乡，继承外婆的老店，整理旧相机时意外发现自己的身世之谜。',owner:'虚构晴川工作室',status:'unknown',source:'示例中尚未取得确认',checkedAt:''},
    {title:'山城第七站',aliases:[],synopsis:'一名公交司机寻找走散的双胞胎弟弟。',status:'unknown',source:'',checkedAt:''}
  ];
  const demos = {title:'海岛来信',synopsis:'摄影师辞职回乡，继承了外婆留在海岛上的照相馆，修复旧照片时找到了旧信。',batch:'海风寄来一封信\n山城第七站\n峡谷的花火'};
  const modes = {title:'剧名',synopsis:'剧情简介',batch:'批量剧名'};
  const statusLabels = {protected:'已开启保护',unprotected:'未开启保护',unknown:'待核实'};
  const today = () => new Date(Date.now()+28800000).toISOString().slice(0,10);
  let state = {records:[],history:[],revision:0}, page='search', mode='title', result=null, demo=false;
  let filter='',term='',libPage=1,queryPage=1,editing=null, pending=[],toastTimer,ready=false, saving=false;
  const drafts = {title:'',synopsis:'',batch:''};
  function toast(message) {
    clearTimeout(toastTimer);
    const box = $('#toast');
    box.textContent=message; box.hidden=false;
    toastTimer=setTimeout(()=>box.hidden=true,3500);
  }
  function report(err) {
    const box = $('#dialog[open] .error');
    if (box) {box.textContent=err.message;box.hidden=false;box.scrollIntoView({block:'nearest'});}
    else toast(err.message);
  }
  async function api(path, method='GET', body) {
    let response;
    try {
      response=await fetch('/api/'+path, {method,headers:{'X-Drama-Key':key,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),cache:'no-store'});
    } catch { throw Error('本机服务已断开，请重新打开剧查查。'); }
    if (response.status===409) throw Error('其他窗口已更新剧库，请刷新后重试。');
    if (response.status===403) throw Error('本机服务已重新启动，请刷新页面。');
    if (response.status===204) return {};
    let data;
    try {data=await response.json();} catch {throw Error('无法读取本机服务返回的数据，请重新打开程序。');}
    if (!response.ok) throw Error(data.error || '操作失败，请重试。');
    return data;
  }
  function readLocal(){
    try { return JSON.parse(localStorage.getItem(fileStore)||'null') || {records:[],history:[],revision:0}; }
    catch { throw Error('无法读取浏览器中的剧库，请检查存储权限或使用桌面版。'); }
  }
  async function save(changes) {
    if (!ready || saving) throw Error('请稍等，剧库正在读写。');
    saving=true;
    try {
      const next={...state,...changes};
      if (desktop) next.revision=(await api('state','PUT',next)).revision;
      else {
        if (readLocal().revision!==state.revision) throw Error('其他窗口已更新剧库，请刷新后重试。');
        next.revision++;
        try { localStorage.setItem(fileStore,JSON.stringify(next)); }
        catch {throw Error('保存失败，浏览器存储空间不足或已禁用。请先导出备份。');}
      }
      state=next;
    } finally {saving=false;}
  }
  function download(name,content,type='text/csv') {
    const url=URL.createObjectURL(new Blob([content],{type:type+';charset=utf-8'}));
    const a=document.createElement('a'); a.href=url; a.download=name; a.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
  const dateLine = v=>new Date(v).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
  function go(next) {
    page=next;
    for(const section of document.querySelectorAll('main>section')) section.hidden=section.id!==next;
    for(const b of document.querySelectorAll('nav button')) b.setAttribute('aria-current',String(b.dataset.go===page));
    if(page==='search') {drawInput(); below();}
    if(page==='library') library();
    if(page==='history') historyList();
  }
  function drawInput() {
    for (const b of document.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed',String(b.dataset.mode===mode));
    const title=mode==='title';
    const ph=mode==='synopsis'?'粘贴剧情简介，尽量写清人物关系、关键情节和故事转折。':'每行输入一个剧名，一次最多查询 100 个剧名。';
    $('#queryArea').innerHTML=`<div class="query ${title?'':'long'}">${title?
      `<input type="search" id="query" aria-label="剧名" maxlength="160" placeholder="输入剧名、别名或部分关键词" autocomplete="off">`:
      `<textarea id="query" aria-label="${modes[mode]}" maxlength="${mode==='synopsis'?5000:16100}" placeholder="${ph}"></textarea>`}
      <button type="submit" class="primary submit">${icon('search')}${title?'一键查询':mode==='batch'?'批量查询':'查找相似剧'}</button></div>`;
    $('#query').value=demo?demos[mode]:drafts[mode];
    $('#query').addEventListener('input',e=>{
      drafts[mode]=e.target.value;
      if(result){result=null;demo=false;below();}
    });
    $('#query').addEventListener('keydown',e=>{
      if (e.key==='Enter' && (e.ctrlKey || e.metaKey)) {e.preventDefault();$('#queryForm').requestSubmit();}
    });
  }
  async function query(isDemo=false) {
    const input=isDemo?demos[mode]:$('#query').value;
    const found=F.run(isDemo?sample:state.records,input,mode);
    demo=isDemo;result=found;queryPage=1;
    if(isDemo) $('#query').value=input;
    below();
    const area=$('#queryResults');
    if (area.getBoundingClientRect().top>innerHeight*.65) area.scrollIntoView({block:'start',behavior:'smooth'});
    if(!demo) {
      drafts[mode]=input;
      const {query,mode:used,count}=found;
      const history=[{query,mode:used,count,time:Date.now()},...state.history.filter(x=>x.mode!==used || x.query!==query)].slice(0,50);
      await save({history});
    }
  }
  const cards = () => `<div class="startcards">${[
    ['new','edit','录入提审反馈','保存剧名、简介与后台提示'],
    ['import','upload','批量导入剧库','粘贴表格或导入 CSV、JSON'],
    ['wechat','repeat','读取微信记录','获取本账号已提审剧目及审核备注']
  ].map(([action,symbol,title,sub])=>`<button class="surface start ${action}" data-action="${action}"><span class="tile">${icon(symbol)}</span><span><strong>${title}</strong><small>${sub}</small></span>${icon('right')}</button>`).join('')}</div>`;
  const subhead=(h,buttons='')=>`<div class="row subhead"><h2>${h}</h2><div class="actions">${buttons}</div></div>`;
  function below(){
    $('#count').textContent=state.records.length;
    const out=$('#below');
    if(result) {out.innerHTML=results(); return;}
    out.innerHTML=state.records.length ? subhead('最近录入',btn('批量导入','import','link','upload')+`<button class="link" data-go="library">查看剧库 ${icon('right')}</button>`)+
      `<div class="surface">${state.records.slice(-4).reverse().map(r=>line(r)).join('')}</div>` :
      subhead('建立我的剧库',btn('下载导入模板','template','link','incoming'))+cards();
  }
  const pill=r=>`<span class="pill ${r.status}">${statusLabels[r.status]}</span>`;
  const clip=(str,n=120)=>esc(str.length>n?str.slice(0,n)+'…':str);
  function line(r,hit=null){
    const reasons={exact:'剧名一致',alias:'别名一致',partial:'部分匹配',similar:'近似剧名',synopsis:`剧情相似度 ${hit?.score}%`};
    return `<article class="entry"><div class="entryText">
      <div class="titleline"><strong>${esc(r.title)}</strong>${hit?`<span class="tag">${reasons[hit.kind]}</span>`:''}${demo?'<span class="tag">虚构示例</span>':''}${r.status==='unknown' && F.hasCopyrightClue(r)?'<span class="tag clue">依据提及版权</span>':''}</div>
      <div class="meta">${esc(r.owner||'未填出品方')}${r.aliases.length?' · 别名 '+esc(r.aliases.join('、')):''}${r.checkedAt?' · '+r.checkedAt+' 核验':''}</div>
      ${hit?.kind==='synopsis'?`<p>${clip(r.synopsis,200)}</p><div class="tags">匹配线索 ${hit.highlights.map(w=>`<span>${esc(w)}</span>`).join('')}</div>`:''}
      ${hit||r.source?`<p class="source">${r.source?clip(r.source,180):'暂无核验依据'}</p>`:''}</div>
      ${pill(r)}${demo?'':btn('详情','detail','link','',`data-id="${esc(r.id)}"`)}</article>`;
  }
  function pager(total,current,type) {
    const last=Math.max(1,Math.ceil(total/12));
    return last===1?'':`<div class="pager">${btn('上一页',type,'outline','',`data-page="${current-1}" ${current===1?'disabled':''}`)}<span>${current} / ${last}</span>${btn('下一页',type,'outline','',`data-page="${current+1}" ${current===last?'disabled':''}`)}</div>`;
  }
  function results(){
    const {hits,rows,summary,count}=result;
    const start=(queryPage-1)*12;
    const heading=demo?'示例结果':'查询结果';
    const demoNote=demo?'<div class="demoline">演示模式 · 以下为虚构剧目和模拟反馈，不写入剧库或查询历史。</div>':'';
    const tools=(rows&&!demo?btn('导出核对清单','batchExport','link','incoming'):'')+btn(demo?'退出示例':'收起结果','reset','quiet','x');
    let list='';
    if(rows){
      list=`<div class="explain">共 ${rows.length} 个剧名，${count} 个命中同名或别名。点击剧名查看核验依据。</div>
        <div class="surface">${rows.slice(start,start+12).map((r,i)=>`<button class="batchrow" data-action="batchrow" data-idx="${i+start}">
          <strong>${esc(r.title)}</strong><span>${r.hits.length} 条候选</span><span>${r.summary.label}</span>${icon('right')}</button>`).join('')}</div>${pager(rows.length,queryPage,'qPage')}`;
    } else {
      list=`<div class="surface">
        <div class="explain"><h3>${summary.label}${count?`<small>共 ${count} 条候选记录</small>`:''}</h3>${esc(summary.description)}
        ${!state.records.length&&!demo?'<p>本机剧库还是空的。可先导入以往的提审反馈。</p>':''}
        ${!demo&&!hits.length?`<div class="actions">${btn('录入这条线索','fromQuery','outline','plus')}${btn('导入记录','import','link','upload')}</div>`:''}</div>
        ${hits.slice(start,start+12).map(h=>line(h.record,h)).join('')}</div>${pager(count,queryPage,'qPage')}`;
    }
    return `<div id="queryResults">${subhead(heading,tools)}${demoNote}${list}</div>`;
  }
  function library() {
    $('#library').innerHTML=`<div class="pagehead"><div><h1>我的剧库</h1><p>共 ${state.records.length} 条本机记录，同名剧的不同核验依据会分别保留。</p></div>
    <div class="actions">${btn('读取微信记录','wechat','outline','repeat')}${btn('导入记录','import','primary','upload')}</div></div>
    <div class="surface filters"><input type="search" aria-label="筛选剧库" placeholder="搜索剧名、别名、出品方或反馈原文" id="filterText">
      <select id="statusFilter" aria-label="筛选保护状态"><option value="">全部状态</option><option value="clue">依据提及版权</option>${Object.entries(statusLabels).map(([v,label])=>`<option value="${v}">${label}</option>`).join('')}</select>
      ${btn('导出表格','csv','quiet','incoming')}${btn('备份剧库','backup','quiet','database')}</div>
    <div id="libResults"></div>`;
    $('#filterText').value=term; $('#statusFilter').value=filter;
    $('#filterText').oninput=e=>{term=e.target.value;libPage=1;listLibrary();};
    $('#statusFilter').onchange=e=>{filter=e.target.value;libPage=1;listLibrary();};
    listLibrary();
  }
  function filtered(){
    const needle=term.trim().toLowerCase();
    return state.records.filter(r=>(!filter||(filter==='clue'?F.hasCopyrightClue(r):r.status===filter))&&(!needle||[r.title,...r.aliases,r.owner,r.source,r.note,r.synopsis].some(t=>t.toLowerCase().includes(needle)))).reverse();
  }
  function listLibrary(){
    const rows=filtered();
    libPage=Math.min(libPage,Math.max(1,Math.ceil(rows.length/12)));
    $('#libResults').innerHTML=rows.length?`<div class="surface">${rows.slice((libPage-1)*12,libPage*12).map(r=>line(r)).join('')}</div>${pager(rows.length,libPage,'libPage')}`:
      state.records.length?`<div class="empty surface">没有符合筛选条件的记录。${btn('重置筛选','clearFilter','link')}</div>`:
      subhead('添加第一条记录',btn('下载导入模板','template','link','incoming'))+cards();
  }
  function historyList(){
    $('#history').innerHTML=`<div class="pagehead"><div><h1>查询历史</h1><p>只保留最近 50 次查询。再次查询时使用当前剧库。</p></div>
      ${state.history.length?btn('清空历史','clearHistory','outline','bin'):''}</div>
      <div class="surface">${state.history.length?state.history.map((r,i)=>`<button class="historyrow" data-action="again" data-idx="${i}">
        <span class="tag">${modes[r.mode]}</span><strong>${clip(r.query,70)}</strong><span>${r.count} ${r.mode==='batch'?'个同名或别名':'条候选'}</span><time>${dateLine(r.time)}</time>${icon('right')}</button>`).join(''):
        `<div class="empty">暂无查询历史。<button class="link" data-go="search">去预查 ${icon('arrow')}</button></div>`}</div>`;
  }

  const dlg=$('#dialog');
  function modal(title,body,actions=''){
    $('#modal').innerHTML=`<div class="row modalhead"><h2 id="dialogTitle">${esc(title)}</h2>${btn('','close','quiet','x','aria-label="关闭"')}</div>
      <div class="modalbody">${body}<p class="error" role="alert" hidden></p></div>${actions?`<div class="modalfoot">${actions}</div>`:''}`;
    if(!dlg.open) dlg.showModal();
    dlg.scrollTop=0;
  }
  dlg.addEventListener('close',()=>{ $('#modal').replaceChildren();pending=[];editing=null; });
  const cancel=()=>btn('取消','close','outline');
  function editForm(record={},adding=false) {
    editing=adding?null:record.id;
    const field=(name,label,placeholder='')=>`<label>${label}<input type="text" name="${name}" placeholder="${esc(placeholder)}" value="${esc(record[name]||'')}"></label>`;
    const multiline=(name,label,placeholder,rows=2)=>`<label>${label}<textarea name="${name}" rows="${rows}" placeholder="${esc(placeholder)}">${esc(record[name]||'')}</textarea></label>`;
    modal(editing?'编辑核验记录':'录入提审反馈',`<form id="edit" class="formgrid">
      ${field('title','剧名 *','填写对应剧目全名')}${field('owner','权利方 / 出品方','用于区分不同版本')}
      <label class="wide">别名<input name="aliases" value="${esc((record.aliases||[]).join('、'))}" placeholder="多个别名用顿号分隔"></label>
      <div class="wide">${multiline('synopsis','剧情简介','填写后即可按相似剧情查找')}</div>
      <label>版权保护状态<select name="status">${['unknown','protected','unprotected'].map(s=>`<option value="${s}" ${record.status===s?'selected':''}>${statusLabels[s]}</option>`).join('')}</select></label>
      <label>核验日期<input name="checkedAt" type="date" max="${today()}" value="${esc(record.checkedAt??today())}"></label>
      <div class="wide">${multiline('source','核验依据','粘贴微信后台完整提示或填写权利方确认的依据',3)}</div>
      <p class="hint wide">已开启和未开启都需提供依据和日期。仅有审核通过、申请保护或未查到记录时，请选“待核实”。</p>
      <div class="wide">${field('note','备注','可填写版本、集数或剧目 ID')}</div>
    </form>`,cancel()+`<button type="submit" form="edit" class="primary">保存记录</button>`);
    $('#edit').onsubmit=async e=>{
      e.preventDefault();
      try {
        const raw=Object.fromEntries(new FormData(e.currentTarget));
        if(editing) raw.id=editing;
        if(record.aliases && raw.aliases===record.aliases.join('、')) raw.aliases=record.aliases;
        const r=D.normalize(raw);
        const merged=D.merge(state.records.filter(item=>item.id!==editing),[r]);
        if(!merged.added) throw Error('剧库已有完全相同的记录。');
        await save({records:merged.records});
        changed('已保存核验记录');
      } catch(err){report(err);}
    };
    $('#edit [name=title]').focus();
  }
  function changed(message,toLibrary=false) {
    if(dlg.open) dlg.close();
    if(toLibrary) {page='library';filter=term='';libPage=1;}
    if (result&&!demo) {result=F.run(state.records,result.query,result.mode);queryPage=1;}
    go(page);toast(message);
  }
  function detail(r) {
    const fields=[['出品方 / 权利方',r.owner],['别名',r.aliases.join('、')],['剧情简介',r.synopsis],['核验依据',r.source],['核验日期',r.checkedAt],['备注',r.note]];
    modal('核验记录',`<div class="titleline"><h3>${esc(r.title)}</h3>${pill(r)}</div><dl>${fields.map(([k,v])=>`<dt>${k}</dt><dd>${esc(v||'未填写')}</dd>`).join('')}</dl><p class="hint">此状态来自本机记录，实际情况请以最新的微信后台提示和授权文件为准。</p>`,
      btn('删除','remove','danger','bin',`data-id="${esc(r.id)}"`)+btn('编辑记录','edit','primary','edit',`data-id="${esc(r.id)}"`));
  }
  function importForm(){
    modal('批量导入剧库',`<div class="row"><h3>从文件或表格导入</h3>${btn('下载模板','template','link','incoming')}</div>
      <label class="file">${icon('upload')}<strong id="filename">选择 CSV、TSV 或 JSON 文件</strong><input type="file" id="file" accept=".csv,.tsv,.txt,.json"></label>
      <label>也可以直接粘贴表格<textarea id="paste" rows="5" placeholder="剧名&#9;版权保护状态&#9;核验依据&#9;核验日期"></textarea></label>
      <p class="hint">可只粘贴一列剧名，每行一个，状态默认为待核实。多列表格请带表头。已开启和未开启必须附核验依据及日期。支持微信的剧目列表 JSON。</p>`,cancel()+btn('预览导入','preview','primary','arrow'));
    $('#file').onchange=()=>{const f=$('#file').files[0]; if(f){$('#filename').textContent=f.name;$('#paste').value='';}};
    $('#paste').oninput=()=>{$('#file').value='';$('#filename').textContent='选择 CSV、TSV 或 JSON 文件';};
  }
  async function readImport() {
    const file=$('#file').files[0];
    let value=$('#paste').value;
    if (file) {
      if(file.size>32*1024*1024) throw Error('文件超过 32 MB，请分批导入。');
      const data=await file.arrayBuffer();
      try {value=new TextDecoder('utf-8',{fatal:true}).decode(data);}
      catch {value=new TextDecoder('gb18030',{fatal:true}).decode(data);}
    }
    const parsed=F.parseImport(value);
    if(parsed.errors.length) throw Error(parsed.errors.slice(0,5).join('\n')+(parsed.errors.length>5?`\n共 ${parsed.errors.length} 个问题，请修正后重试。`:''));
    preview(parsed.records);
  }
  function preview(incoming){
    if (!incoming.length) throw Error('没有可导入的记录。');
    pending=incoming;
    const {added,skipped}=D.merge(state.records,pending);
    const remarks=incoming.filter(F.hasCopyrightClue);
    const sorted=remarks.concat(incoming.filter(r=>!F.hasCopyrightClue(r)));
    modal('确认导入',`<h3>将新增 ${added} 条，跳过 ${skipped} 条重复记录</h3>
      <p>以下预览前 ${Math.min(5,pending.length)} 条，优先显示依据中含“版权”或“著作权”的记录。不同的核验依据会分别保留。</p>
      ${sorted.slice(0,5).map(r=>`<div class="previewrow"><div class="row"><b>${esc(r.title)}</b>${pill(r)}</div><p>${clip(r.source,120)||'暂无核验依据'}</p></div>`).join('')}`,
      cancel()+btn('确认导入','confirmImport','primary','',added?'':'disabled'));
  }
  function wechat(){
    modal('读取微信记录',`<h3>只读取你有权管理的小程序</h3><p>获取本账号已提交的剧名、简介和制作方。审核失败或驳回时，尝试读取剧集审核备注。提交前出现的提示可能没有留存。</p>
      <p class="notice">所有同步记录先标为“待核实”。请查看反馈原文，核实对应的剧目版本后再更新状态。</p>
      ${desktop?`<label>小程序临时调用凭证<input type="password" id="access" autocomplete="off" maxlength="2048" placeholder="access_token 或 authorizer_access_token"></label>
      <p class="hint">由已授权的技术人员在本机填写。仅发送到微信官方接口，不保存凭证。请勿输入微信密码、AppSecret 或将凭证发到聊天中。</p>`:
      '<p>直接读取需要打开 Windows 版「剧查查.exe」。离线版可导入微信剧目列表 JSON 或已整理的表格。</p>'}
      <a target="_blank" rel="noopener noreferrer" href="https://developers.weixin.qq.com/miniprogram/dev/platform-capabilities/industry/mini-drama/mini_drama.html">查看微信官方接口范围 ${icon('external')}</a>`,
      cancel()+(desktop?btn('读取并预览','sync','primary','repeat'):btn('导入记录','import','primary','upload')));
  }
  async function sync(button) {
    const field=$('#access'), token=field.value.trim();
    if(!token) throw Error('请填写临时调用凭证。');
    field.value='';button.disabled=true;button.textContent='读取中…';
    try {
      const reply=await api('wechat','POST',{token});
      if (field.isConnected && dlg.open) preview(reply.records.map(D.normalize));
    } catch(error){if(field.isConnected && dlg.open)throw error;}
    finally{button.disabled=false;button.textContent='读取并预览';}
  }
  function help() {
    modal('使用说明',`<h3>能查到哪些剧？</h3>
      <p>查询只覆盖本机已有记录。微信公开的短剧接口可查询本账号已提交的剧目和授权关系，未找到按剧名或简介查询其他主体保护开关的公开接口。</p>
      <h3>第一次使用</h3><p>先录入历史提审反馈，或导入带表头的表格。桌面版还可读取本账号的已提审剧目。微信审核通过、保护申请和版权授权是不同信息，不能直接当成保护开关。</p>
      <h3>怎么看结果？</h3><p>先核对剧名和别名，再看出品方、版本、核验依据和日期。剧情匹配依据文字片段和部分相近用词，相似度只用于排序。未命中、未开启均不代表已取得使用授权。</p>
      <h3>保存与备份</h3><p>${desktop?'剧库和历史以文件形式保存在当前 Windows 用户的本地应用数据目录 JuChaCha 中。':'此离线版保存在当前浏览器中，与桌面版分开存储。更换路径、浏览器或清理数据可能导致记录不可见。'} 在“我的剧库”里备份 JSON，下次使用“导入记录”恢复。备份不含查询历史。</p>
      <a target="_blank" rel="noopener noreferrer" href="https://developers.weixin.qq.com/miniprogram/dev/platform-capabilities/industry/mini-drama/mini_drama.html">微信短剧媒资管理文档 ${icon('external')}</a>`,btn('知道了','close','primary'));
  }
  function exportBatch(){
    function cell(v){
      let s=String(v);
      if(/^[\s\u0000-\u001f\u200b]*[=+\-@＝＋－＠]/.test(s)) s="'"+s;
      return '"'+s.replace(/"/g,'""')+'"';
    }
    const lines=[['查询剧名','预查结果','同名及别名记录数','近似记录数','同名或别名依据（需核对版本和日期）']];
    for(const r of result.rows){
      const exact=r.hits.filter(F.exact);
      lines.push([r.title,r.summary.label,exact.length,r.hits.length-exact.length,exact.map(h=>[h.record.title,h.record.owner,statusLabels[h.record.status],h.record.checkedAt,h.record.source].filter(Boolean).join(' · ')).join('\n')]);
    }
    download(`批量预查-${today()}.csv`,'\ufeff'+lines.map(row=>row.map(cell).join(',')).join('\r\n'));
  }

  async function handle(button) {
    const {go:next,action,mode:nextMode,id,idx,page:n}=button.dataset;
    if(!ready && action!=='help' && action!=='close') return;
    const row=state.records.find(r=>r.id===id);
    if(next){
      if(demo) {demo=false;result=null;}
      if(next==='library'){filter=term='';libPage=1;}
      go(next);window.scrollTo(0,0);return;
    }
    if(nextMode){
      mode=nextMode;demo=false;result=null;drawInput();below();$('#query').focus();return;
    }
    switch(action){
      case 'help': help();break;
      case 'new': editForm({},true);break;
      case 'fromQuery': editForm({[mode]:result.query},true);break;
      case 'detail': detail(row);break;
      case 'edit': editForm(row);break;
      case 'remove':
        modal('删除核验记录',`<p>确定删除《${esc(row.title)}》的这条记录吗？其他同名记录会保留。</p>`,cancel()+btn('确认删除','confirmDelete','danger','bin',`data-id="${esc(id)}"`));break;
      case 'confirmDelete':
        await save({records:state.records.filter(r=>r.id!==id)});changed('已删除该条记录');break;
      case 'demo': await query(true);break;
      case 'reset': result=null;demo=false;drawInput();below();$('#query').focus();break;
      case 'close': dlg.close();break;
      case 'wechat': wechat();break;
      case 'sync': await sync(button);break;
      case 'import': importForm();break;
      case 'preview': await readImport();break;
      case 'confirmImport': {
        const merged=D.merge(state.records,pending);
        await save({records:merged.records});changed(`成功导入 ${merged.added} 条记录`,true);break;
      }
      case 'template': download('剧查查-导入模板.csv',D.template());break;
      case 'csv': {
        const rows=filtered();
        if(!rows.length) throw Error('当前没有可导出的记录。');
        download(`剧库-${today()}.csv`,D.toCSV(rows));break;
      }
      case 'backup':
        if(!state.records.length)throw Error('剧库为空，暂无可备份的记录。');
        download(`剧库备份-${today()}.json`,JSON.stringify({records:state.records},null,2),'application/json');break;
      case 'batchExport': exportBatch();break;
      case 'batchrow':{
        const item=result.rows[Number(idx)];
        modal(item.title,`${demo?'<div class="demoline">演示模式 · 虚构数据</div>':''}<h3>${item.summary.label}</h3><p>${esc(item.summary.description)}</p>${item.hits.slice(0,25).map(h=>line(h.record,h)).join('')}${item.hits.length>25?'<p>仅显示前 25 条，更多结果可按剧名查询。</p>':''}`,
          demo?btn('关闭','close'):btn('单独查此剧','oneTitle','primary','search',`data-idx="${idx}"`));break;
      }
      case 'oneTitle': dlg.close();drafts.title=result.rows[Number(idx)].title;mode='title';drawInput();await query();break;
      case 'qPage':queryPage=Number(n);below();$('#queryResults').scrollIntoView();break;
      case 'libPage':libPage=Number(n);listLibrary();window.scrollTo(0,0);break;
      case 'clearFilter':term=filter='';libPage=1;library();break;
      case 'again':{
        const old=state.history[Number(idx)];
        mode=old.mode;drafts[mode]=old.query;go('search');window.scrollTo(0,0);await query();break;
      }
      case 'clearHistory':modal('清空查询历史','<p>确定清空本机所有查询历史吗？剧库中的记录会保留。</p>',cancel()+btn('确认清空','confirmClear','danger','bin'));break;
      case 'confirmClear':await save({history:[]});changed('已清空历史');break;
    }
  }
  document.addEventListener('click',e=>{
    const b=e.target.closest('button');
    if (b && (b.dataset.go||b.dataset.action||b.dataset.mode)) handle(b).catch(report);
  });
  $('#queryForm').onsubmit=e=>{e.preventDefault();query(demo && $('#query').value===demos[mode]).catch(report);};
  async function init(){
    $('#storage').textContent=desktop?'剧库和查询历史保存在本机':'离线版 · 记录保存在当前浏览器';
    try {
      const data=desktop?await api('state'):readLocal();
      data.records=data.records.map(D.normalize);
      if(!Array.isArray(data.history)||!Number.isSafeInteger(data.revision)) throw Error('剧库文件不完整。');
      state=data;ready=true;go('search');
      if(desktop)setInterval(()=>api('ping').catch(()=>{}),60000);
    }catch(error){$('#loading').textContent=error.message;}
  }
  init();
})();
