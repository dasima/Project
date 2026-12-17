"use strict";

// A conversation belongs to this browser, gateway origin and project. Only
// complete, successfully paired turns are sent back as context.
const chatWorkspace = (() => {
  let prefix, current, activeMenu, previousFocus, storageWarning = false;
  const threads = new Map();
  const drafts = new Map();
  const running = new Map();
  const byProvider = (a,b) => providerOrder.indexOf(vendor(a))-providerOrder.indexOf(vendor(b));
  const starters = [
    ["MapPinned", "规划周末旅行", "帮我规划一个周末旅行"],
    ["CodeXml", "编写 Python 代码", "写一个 Python 快速排序函数"],
    ["Lightbulb", "解释大语言模型", "用简单的话解释大语言模型"]
  ];

  const newId = () => crypto.randomUUID();
  const available = id => state.models.some(m => m.id === id);
  const busy = () => running.has(current.id);
  const ordered = () => [...threads.values()].sort((a,b) =>
    Number(b.pin) - Number(a.pin) || b.updated - a.updated);
  const fresh = (model, temp = false) => ({
    id: newId(), model, temp, title: temp ? "临时对话" : "新对话",
    pin: false, updated: Date.now(), turns: []
  });
  const glyph = (model, size = 18) =>
    `<span class="chat-mark" style="--mark:${size}px">${marks[vendor(model)] || icon("Box",size)}</span>`;
  const iconButton = (action,title,g,size = 17) =>
    `<button type="button" class="chat-icon" data-chat="${action}" aria-label="${title}" title="${title}">${icon(g,size)}</button>`;

  function remember(t) {
    if (t.temp || !t.turns.length || !threads.has(t.id)) return;
    try {
      localStorage.setItem(prefix + t.id, JSON.stringify(t));
    } catch {
      if (!storageWarning) toast("浏览器存储不可用或空间不足，最新内容仅保留在本页。");
      storageWarning = true;
    }
  }

  function rememberSelection() {
    try {
      if (current.temp || !current.turns.length) sessionStorage.removeItem(prefix + "active");
      else sessionStorage.setItem(prefix + "active", current.id);
    } catch {}
  }

  function loadThreads() {
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(prefix)) continue;
        try {
          const t = JSON.parse(localStorage.getItem(key));
          if (t.temp || !/^[0-9a-f-]{36}$/.test(t.id) || key !== prefix + t.id ||
              !Array.isArray(t.turns) || typeof t.title !== "string" || !t.turns.every(turn =>
                typeof turn.prompt === "string" && typeof turn.text === "string" &&
                typeof turn.model === "string" && /^[0-9a-f-]{36}$/.test(turn.id))) continue;
          for (const turn of t.turns) {
            if (turn.phase === "stream") {
              turn.phase = "error";
              turn.error = "页面已刷新，请先核对本次用量。";
            }
          }
          threads.set(t.id,t);
        } catch { /* Ignore an unreadable record, keeping other chats available. */ }
      }
      current = threads.get(sessionStorage.getItem(prefix + "active"));
    } catch { storageWarning = true; }
    if (!current) current = fresh(state.choice);
    if (!available(current.model)) current.model = state.models[0]?.id || "";
  }

  function init() {
    prefix = `chy.chat.v1:${state.mode}:${state.base}:${state.balance?.project_id || "preview"}:`;
    loadThreads();
    document.addEventListener("click", action);
    document.addEventListener("pointerdown", e => {
      if (activeMenu && !activeMenu.contains(e.target) && !previousFocus?.contains(e.target)) dismissMenu();
    });
    document.addEventListener("keydown", e => {
      if (page() !== "chat" || dialog.open || e.isComposing) return;
      if (e.key === "Escape") {
        if (activeMenu) { e.preventDefault(); dismissMenu(true); }
        else if (busy()) stop();
        return;
      }
      if (activeMenu && ["ArrowDown","ArrowUp"].includes(e.key)) {
        e.preventDefault();
        const buttons = [...activeMenu.querySelectorAll("button:not(:disabled):not([hidden])")];
        if (!buttons.length) return;
        const i = buttons.indexOf(document.activeElement);
        const next = e.key==="ArrowDown" ? i+1 : i<=0 ? buttons.length-1 : i-1;
        buttons[next % buttons.length].focus();
      }
      if (e.ctrlKey || e.metaKey) {
        if (e.key.toLowerCase() === "k") { e.preventDefault(); search(); }
        if (e.shiftKey && e.key.toLowerCase() === "o") { e.preventDefault(); newChat(); }
      }
    });
    window.addEventListener("resize", () => { dismissMenu(); resizeEditor(); });
    window.addEventListener("storage", event => {
      if (!event.key?.startsWith(prefix) || event.newValue) return;
      const id = event.key.slice(prefix.length);
      threads.delete(id);
      if (current.id === id && !busy()) current = fresh(current.model);
      if (page() === "chat") show();
    });
  }

  function hide() {
    dismissMenu();
    $("#chatSide").replaceChildren();
  }

  function show() {
    dismissMenu();
    const first = !current.turns.length;
    document.title = current.title + " · chy";
    root.innerHTML = `<div id="chatWindow" class="${first?"welcome":""}">
      <div class="chat-bar">
        <div class="chat-bar-title">
          ${iconButton("sidebar","切换侧边栏","PanelLeft",19)}
          <span id="threadTitle">${esc(current.title)}</span>
          ${!first ? iconButton("more","对话选项","Ellipsis",18) : ""}
        </div>
        <div class="chat-tools">
          <button class="mode-label ${state.mode}" data-chat="mode"><i></i>${state.mode==="live"?"真实计费":state.mode==="offline"?"离线预览":"本地模拟"}</button>
          <span class="bar-divider"></span>
          <button data-chat="temporary" class="chat-icon ${current.temp?"is-on":""}" title="${current.temp?"退出临时对话":"临时对话"}" aria-label="${current.temp?"退出临时对话":"临时对话"}" aria-pressed="${current.temp}">${icon("MessageCircleDashed",20)}</button>
          ${iconButton("new","新建对话","SquarePen",18)}
        </div>
      </div>
      <div id="transcript" tabindex="0" aria-label="对话消息"><div class="chat-column" id="turns"></div></div>
      <div class="compose-area">
        ${first ? "" : '<button id="latestTurn" data-chat="bottom" aria-label="回到最新消息" hidden>'+icon("ArrowDown",18)+'</button>'}
        <div class="chat-column">
          ${first ? welcome() : ""}
          <div class="composer">
            <textarea rows="1" id="chatPrompt" placeholder="${first?"向 chy 提问，或输入你的想法…":"继续对话…"}" aria-label="输入消息" maxlength="100000"></textarea>
            <div class="compose-tools">
              ${iconButton("file","添加文本文件","Plus",20)}
              <input type="file" id="textFile" hidden accept=".md,.txt,.json,.csv,.py,.go,.js,.ts,.html,.css,.sql,.yaml,.yml,.log">
              <span class="compose-divider"></span>
              <button id="chooseModel" data-chat="models" aria-haspopup="menu" aria-label="选择模型" aria-expanded="false"></button>
              <span class="fill"></span>
              ${iconButton("context","上下文设置","SlidersHorizontal",17)}
              <button id="chatSend" data-chat="send" aria-label="发送消息"></button>
            </div>
          </div>
          ${first ? suggestions() : ""}
        </div>
      </div>
      <p id="chatNote"></p>
    </div>`;
    drawSide();
    renderTurns();
    updateControls();
    const input = $("#chatPrompt");
    input.value = drafts.get(current.id) || "";
    input.oninput = () => { drafts.set(current.id,input.value); resizeEditor(); };
    input.onkeydown = e => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (!busy()) submit();
      }
    };
    $("#textFile").onchange = loadFile;
    if (!first) {
      const view=$("#transcript"), jump=$("#latestTurn");
      view.onscroll=()=>{ jump.hidden=view.scrollHeight-view.clientHeight-view.scrollTop<120; };
    }
    resizeEditor();
    scrollDown();
    if (innerWidth>720 && !busy()) input.focus({preventScroll:true});
  }

  // Original folded paper mark in the same violet family as the chy wordmark.
  function welcome() {
    return `<div class="intro">
      <svg class="mascot" viewBox="0 0 120 88" aria-hidden="true">
        <defs>
          <linearGradient id="ear" x1="0" y1="0" x2=".8" y2=".8"><stop stop-color="#c6beff"/><stop offset="1" stop-color="#6d60e5"/></linearGradient>
          <linearGradient id="case" x1=".2" y1="0" x2=".8" y2="1"><stop stop-color="#e6e2ff"/><stop offset=".5" stop-color="#a69afb"/><stop offset="1" stop-color="#7363e8"/></linearGradient>
          <linearGradient id="face" x1=".1" y1="0" x2=".7" y2="1"><stop stop-color="#3c386b"/><stop offset="1" stop-color="#171636"/></linearGradient>
          <radialGradient id="shade"><stop stop-color="#7561eb" stop-opacity=".24"/><stop offset="1" stop-color="#8170fa" stop-opacity="0"/></radialGradient>
        </defs>
        <ellipse cx="60" cy="79" rx="37" ry="6" fill="url(#shade)"/>
        <g transform="rotate(-6 60 44)">
          <path d="M59 26V14" stroke="#8675ed" stroke-width="4" stroke-linecap="round"/>
          <circle cx="59" cy="12" r="5.5" fill="url(#ear)"/>
          <rect x="20" y="38" width="80" height="23" rx="9" fill="url(#ear)"/>
          <rect x="26" y="21" width="68" height="52" rx="21" fill="#6653cf"/>
          <rect x="26" y="19" width="68" height="51" rx="21" fill="url(#case)"/>
          <path d="M32 32Q37 22 49 22H70" fill="none" stroke="#fff" stroke-width="2.5" stroke-linecap="round" opacity=".65"/>
          <rect x="33.5" y="31" width="53" height="32.5" rx="14.5" fill="url(#face)" stroke="#e1dbff" stroke-width="2"/>
          <path d="M48 44v7m24-7v7" stroke="#fff" stroke-width="5.5" stroke-linecap="round"/>
          <path d="M56 51q4 4 8 0" stroke="#c4bcff" stroke-width="2" stroke-linecap="round" fill="none"/>
        </g>
        <path d="M98 7q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9" fill="#8e80f1"/>
        <path d="M14 23q1 5 6 6-5 1-6 6-1-5-6-6 5-1 6-6" fill="#b4a8ff"/>
      </svg>
      <h1>${current.temp?"临时对话":"今天想聊点什么？"}</h1></div>`;
  }

  function suggestions() {
    return `<div class="starters">${starters.map(([g,label],i) =>
      `<button data-chat="prompt" data-example-index="${i}">${icon(g,16)}${label}</button>`).join("")}</div>`;
  }

  function drawSide() {
    if (page()!=="chat") return;
    const picks = [];
    const candidates = [current.model,...state.stars,...state.models.map(m=>m.id)];
    for (const id of candidates) {
      if (available(id) && !picks.some(x => vendor(x) === vendor(id))) picks.push(id);
    }
    picks.sort(byProvider);
    $("#chatSide").innerHTML = `<div class="chat-home"><a class="chat-brand" href="#chat" data-chat="new">${$(".wordmark svg").outerHTML.replaceAll("chy","chatBrand")}<b>chy</b></a>
      ${iconButton("sidebar","收起侧边栏","PanelLeft",19)}</div>
      <div class="chat-links">
        <button data-chat="new" class="side-link ${current.turns.length||current.temp?"":"selected"}">${icon("SquarePen",17)}新对话<kbd>Ctrl ⇧ O</kbd></button>
        <button data-chat="search" class="side-link">${icon("Search",17)}搜索对话<kbd>Ctrl K</kbd></button>
        <a class="side-link" href="#models">${icon("Boxes",17)}模型广场</a>
      </div>
      <div class="quick-models">
        <div class="sidebar-label">切换模型<button data-chat="models" title="查看全部模型" aria-label="查看全部模型">全部 ${state.models.length} ${icon("ChevronRight",14)}</button></div>
        <div class="quick-options">${picks.map(id=>`<button data-chat="select" data-model="${esc(id)}" title="${vendor(id)} · ${esc(nameOf(id))}" class="side-link ${current.model===id?"active-model":""}">${glyph(id,17)}<span>${esc(nameOf(id))}</span>${current.model===id?icon("Check",15):""}</button>`).join("")}</div>
      </div>
      <div class="sidebar-label">最近对话</div>
      <div class="recent-list">${ordered().map(t=>`<div class="thread-item ${t===current?"is-current":""}">
        <button data-chat="open" data-thread="${t.id}" title="${esc(t.title)}">${t.pin?icon("Pin",14):""}<span>${esc(t.title)}</span>${running.has(t.id)?'<i class="running-dot"></i>':""}</button>
        <button class="chat-icon" data-chat="more" data-thread="${t.id}" aria-label="管理对话 ${esc(t.title)}">${icon("Ellipsis",16)}</button>
      </div>`).join("")||'<p class="no-chats">暂无历史对话</p>'}</div>
      <div class="chat-account">
        <a href="#play" class="side-link developer-link">${icon("SquareTerminal",17)}开发者控制台${icon("ArrowUpRight",15)}</a>
        <button class="chat-profile" data-chat="account">
          <span class="chat-avatar">C</span><span class="profile-label"><b>${state.mode==="live"?"当前项目":state.mode==="mock"?"本地项目":"离线预览"}</b><small>余额 <span id="chatBalance">${money(state.balance?.available_micro)}</span></small></span>${icon("ChevronsUpDown",16)}
        </button>
      </div>`;
    const active = $(".quick-options .active-model");
    if (active) active.parentElement.scrollTop=Math.max(0,active.offsetTop+active.offsetHeight-active.parentElement.clientHeight);
  }

  function updateControls() {
    if (!$("#chooseModel")) return;
    const id=current.model, ok=available(id);
    $("#chooseModel").innerHTML = (ok ? glyph(id,17) + `<span>${esc(nameOf(id))}</span>` : "暂无可用模型") + icon("ChevronDown",14);
    const button=$("#chatSend");
    button.disabled = !busy() && (!ok || !$("#chatPrompt").value.trim());
    button.innerHTML = busy()?icon("Square",14):icon("ArrowUp",19);
    button.title = busy() ? "停止生成" : "发送消息";
    button.setAttribute("aria-label",button.title);
    button.classList.toggle("stop",busy());
    $("#chatNote").textContent = current.temp ? "临时对话不保存历史，网关仍按用量计费。"
      : current.isolated ? "单轮模式已开启，仅发送本次输入。"
      : state.mode==="live" ? "对话按所选模型计费。切换模型后会把历史上下文发给新模型。"
      : "当前使用模拟回复，重要信息请核实。";
    $("#threadTitle").textContent = current.title;
  }

  function resizeEditor() {
    const input=$("#chatPrompt");
    if (!input) return;
    input.style.height="auto";
    input.style.height=Math.min(input.scrollHeight,Math.max(innerHeight*.28,96))+"px";
    updateControls();
  }

  function setDraft(text) {
    const input=$("#chatPrompt");
    if (!input) return;
    input.value=text;
    input.dispatchEvent(new Event("input"));
    input.focus();
  }

  async function loadFile(e) {
    const file=e.target.files[0], thread=current;
    if (!file) return;
    e.target.value="";
    if (file.size>32768 || !/\.(md|txt|csv|json|py|go|js|ts|html|css|sql|yaml|yml|log)$/i.test(file.name)) {
      toast("请选择不超过 32 KB 的纯文本或代码文件。"); return;
    }
    try {
      const text = new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer());
      if (text.includes("\0") || !text.trim()) throw Error();
      if (current!==thread || !$("#chatPrompt")) return;
      setDraft(($("#chatPrompt").value + "\n\n" + file.name + "\n" + text).trim());
      toast("文本已加入草稿，请检查敏感信息后再发送。");
    } catch { toast("无法读取该文件，请使用 UTF-8 文本。"); }
  }

  function scrollDown() {
    const view = $("#transcript");
    if (view) view.scrollTop = view.scrollHeight;
  }

  function shownText(turn) {
    return state.mode === "live" ? turn.text : turn.text.replace(/^【(?:本地模拟|离线预览)】\s*/, "");
  }

  function reply(turn) {
    const typing = turn.phase === "stream", text = shownText(turn), row = turn.row;
    const usage = row?.amount != null ? `${money(row.amount)} · ${Number(row.input||0)+Number(row.output||0)} tokens`
      : row ? label(row.status) : "查看请求";
    return `<div class="response-name">${glyph(turn.model,20)}<b>${esc(nameOf(turn.model))}</b></div>
      <div class="response-body">${chatMarkdown(text)}${typing?'<i class="typing" aria-label="正在生成"></i>':""}</div>
      ${turn.error ? `<div class="turn-error">${esc(turn.error)} <button data-chat="edit">放回草稿</button></div>` : ""}
      ${typing ? "" : `<div class="response-foot">
        ${text ? iconButton("copy","复制回复","Copy",15) : ""}
        ${row || turn.requestId ? `<button data-chat="usage" title="查看本轮用量">${esc(usage)} ${icon("ChevronRight",13)}</button>` : ""}
      </div>`}`;
  }

  function renderTurns() {
    $("#turns").innerHTML = current.turns.map(t => `<article class="chat-turn" data-turn="${t.id}">
      <div class="question"><div>${esc(t.prompt)}</div>${iconButton("edit","编辑并重新提问","PenLine",14)}</div>
      <div class="reply">${reply(t)}</div></article>`).join("");
  }

  function redraw(thread, turn) {
    if (current !== thread || page() !== "chat") return;
    const details=$("#turnBill");
    if (details?.dataset.turn===turn.id && turn.row) details.innerHTML=detail(turn.row);
    const node = $("article[data-turn='" + turn.id + "'] .reply");
    if (!node) return;
    const view = $("#transcript");
    const follow = view.scrollHeight - view.scrollTop - view.clientHeight < 72;
    node.innerHTML = reply(turn);
    if (follow) scrollDown();
    else view.onscroll?.();
  }

  function stop() {
    running.get(current.id)?.abort();
  }

  async function submit() {
    const t=current, prompt=$("#chatPrompt").value.trim();
    if (busy() || !available(t.model) || !prompt) return;
    const messages=t.isolated ? [] : t.turns.filter(x=>x.phase==="done").flatMap(x=>[
      {role:"user",content:x.prompt}, {role:"assistant",content:x.text}
    ]);
    messages.push({role:"user",content:prompt});
    const turn={id:newId(),model:t.model,prompt,text:"",phase:"stream"};
    const controller=new AbortController();
    running.set(t.id,controller);
    if (!t.turns.length && !t.temp) t.title=Array.from(prompt.replace(/\s+/g," ")).slice(0,24).join("");
    t.updated=Date.now();
    t.turns.push(turn);
    drafts.delete(t.id);
    if (!t.temp) threads.set(t.id,t);
    remember(t);
    rememberSelection();
    show();
    let frame;
    try {
      const result=await chatCompletion({
        model:turn.model, messages, signal:controller.signal,
        onText: delta=>{
          turn.text+=delta;
          if (!frame) frame=requestAnimationFrame(()=>{ frame=null; redraw(t,turn); });
        },
        onRequest: id=>{turn.requestId=id;remember(t);},
        onBilling: row=>{turn.row=row;remember(t);redraw(t,turn);}
      });
      turn.text=result.text;
      turn.row=result.row;
      turn.phase="done";
    } catch(err) {
      turn.phase="error";
      turn.error=err.message || "请求未完成，请核对本次用量。";
    } finally {
      if (frame) cancelAnimationFrame(frame);
      running.delete(t.id);
      remember(t);
      redraw(t,turn);
      if (page()==="chat") {
        drawSide();
        updateControls();
        if (t===current && innerWidth>720 && !dialog.open && !activeMenu) $("#chatPrompt").focus({preventScroll:true});
      }
    }
  }

  function activate(t) {
    if (current!==t && (current.temp || !current.turns.length)) {
      drafts.delete(current.id);
      if (current.temp) stop();
    }
    current=t;
    if (!available(t.model)) t.model=state.models[0]?.id || "";
    rememberSelection();
    document.body.classList.remove("opened");
    if (dialog.open) dialog.close();
    if (page()==="chat") show();
    else go("chat");
  }

  function newChat(model, temp=false) {
    activate(fresh(model || current.model || state.choice,temp));
  }

  function selectModel(id) {
    if (!available(id)) return;
    const changed=current.model!==id;
    current.model=id;
    remember(current);
    drawSide();
    updateControls();
    document.body.classList.remove("opened");
    if (changed && current.turns.length) {
      toast(state.mode==="live" && !current.isolated ?
        "下一条消息会把对话上下文发给 "+nameOf(id)+"，可在上下文设置中关闭。" : "下一条消息将使用 "+nameOf(id));
    }
    if (innerWidth>720) $("#chatPrompt").focus({preventScroll:true});
  }

  function dismissMenu(focus=false) {
    if (!activeMenu) return;
    activeMenu.remove();
    activeMenu=null;
    previousFocus?.setAttribute("aria-expanded","false");
    if (focus) previousFocus?.focus({preventScroll:true});
    previousFocus=null;
  }

  function popup(anchor,html,kind) {
    if (activeMenu && previousFocus===anchor) { dismissMenu(true);return; }
    dismissMenu();
    const menu=document.createElement("div");
    menu.className="chat-menu "+kind;
    menu.setAttribute("role","menu");
    menu.innerHTML=html;
    document.body.append(menu);
    previousFocus=anchor;
    anchor.setAttribute("aria-expanded","true");
    activeMenu=menu;
    const r=anchor.getBoundingClientRect(), below=innerHeight-r.bottom-15, above=r.top-15;
    const up=below<menu.offsetHeight && above>below;
    menu.style.maxHeight=Math.max(110,up?above:below)+"px";
    menu.style.left=Math.max(8,Math.min(innerWidth-menu.offsetWidth-8,r.left))+"px";
    menu.style.top=Math.max(8,up?r.top-menu.offsetHeight-6:r.bottom+6)+"px";
    const selected=menu.querySelector('[aria-checked="true"]') || menu.querySelector("button");
    selected?.focus({preventScroll:true});
    if (selected) selected.scrollIntoView({block:"nearest"});
    return menu;
  }

  function models(anchor) {
    const grouped=[...state.models].sort((a,b)=>byProvider(a.id,b.id));
    const list=grouped.map(m=>`<button role="menuitemradio" aria-checked="${m.id===current.model}" data-chat="select" data-model="${esc(m.id)}">
      ${glyph(m.id,20)}<span><b>${esc(nameOf(m.id))}</b><small>输入 ${cost(m,"input")}　输出 ${cost(m,"output")}</small></span>
      ${current.model===m.id?icon("Check",17):""}</button>`).join("");
    const menu=popup(anchor,`<div class="menu-label">选择模型 <small>${state.mode==="live"?"":"示例"}价格 / 百万 Token</small></div>
      <label class="model-search">${icon("Search",15)}<input type="search" aria-label="搜索模型或供应商" placeholder="搜索模型或供应商" autocomplete="off"></label>
      <div class="model-options">${list || '<p>暂无授权模型</p>'}<p class="no-matches" hidden>没有匹配的模型</p></div>`,"model-menu");
    if (!menu || !list) return;
    const search=menu.querySelector("input"), options=menu.querySelector(".model-options");
    const buttons=[...options.querySelectorAll("button")];
    search.oninput=()=>{
      for (const b of buttons) b.hidden=!matchesModel(b.dataset.model,search.value);
      options.querySelector(".no-matches").hidden=buttons.some(b=>!b.hidden);
      options.scrollTop=0;
    };
    search.onkeydown=e=>{
      if (e.key==="Enter" && !e.isComposing) options.querySelector("button:not([hidden])")?.click();
    };
    if (innerWidth>720) search.focus({preventScroll:true});
  }

  function more(anchor,t) {
    const item=(action,g,label,disabled=false)=>`<button role="menuitem" data-chat="${action}" data-thread="${t.id}" ${disabled?"disabled":""}>${icon(g,16)}${label}</button>`;
    popup(anchor,
      (t.temp?"":item("pin",t.pin?"PinOff":"Pin",t.pin?"取消置顶":"置顶对话")+item("rename","PenLine","重命名"))+
      item("export","FileDown","导出 Markdown")+
      item("delete","Trash2","删除对话",running.has(t.id)), "thread-menu");
  }

  function search() {
    dismissMenu();
    modal("搜索对话",'<input id="chatSearch" type="search" aria-label="搜索标题或内容" placeholder="搜索标题或内容…" autocomplete="off"><div id="searchThreads"></div>');
    const field=$("#chatSearch");
    const filter=()=>{
      const q=field.value.trim().toLowerCase(), contains=s=>s.toLowerCase().includes(q);
      const hit=ordered().filter(t=>contains(t.title)||t.turns.some(x=>contains(x.prompt)||contains(x.text)));
      $("#searchThreads").innerHTML=hit.map(t=>`<button data-chat="open" data-thread="${t.id}">${icon(t.pin?"Pin":"MessageSquare",16)}<span>${esc(t.title)}</span></button>`).join("") ||
        `<p>${q?"没有找到相关对话":"暂无历史对话"}</p>`;
    };
    field.oninput=filter;
    field.onkeydown=e=>{
      if (e.key==="Enter" && !e.isComposing) $("#searchThreads button")?.click();
    };
    filter();field.focus();
  }

  function rename(t) {
    modal("重命名对话",`<form id="renameChat"><label class="field">对话名称<input required maxlength="80" value="${esc(t.title)}"></label><div class="row actions"><button type="button" class="btn" data-action="close">取消</button><button class="btn primary">保存</button></div></form>`);
    const field=$("#renameChat input");
    field.select();
    $("#renameChat").onsubmit=e=>{
      e.preventDefault();
      if (!field.value.trim()) return;
      t.title=field.value.trim();
      remember(t);
      dialog.close();
      document.title=current.title+" · chy";
      drawSide();updateControls();
    };
  }

  function remove(t) {
    if (running.has(t.id)) return;
    modal("删除对话",`<p>将从此浏览器删除「${esc(t.title)}」。已产生的用量和账单会保留。</p>
      <div class="row actions"><button class="btn" data-action="close">取消</button><button class="btn danger" id="deleteChat">确认删除</button></div>`);
    $("#deleteChat").onclick=()=>{
      dialog.close();
      try { if (!t.temp) localStorage.removeItem(prefix+t.id); }
      catch { toast("未能清除本地记录，请检查浏览器权限。");return; }
      threads.delete(t.id);
      drafts.delete(t.id);
      if (t===current) newChat();
      else drawSide();
    };
  }

  function download(t) {
    const md=["# "+t.title,...t.turns.map(x=>"## 我\n\n"+x.prompt+"\n\n## "+nameOf(x.model)+"\n\n"+x.text+(x.error?"\n\n"+x.error:""))].join("\n\n");
    const a=document.createElement("a");
    a.href=URL.createObjectURL(new Blob([md],{type:"text/markdown;charset=utf-8"}));
    a.download="chy-"+t.id.slice(0,8)+".md";
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),10000);
  }

  async function showUsage(t,turn) {
    modal("本轮用量",`<p>${esc(nameOf(turn.model))}${state.mode==="live"?"":" · 示例计费"}</p>
      <div id="turnBill" data-turn="${turn.id}">${turn.row ? detail(turn.row) : `<p class="long">请求编号　${esc(turn.requestId)}</p>`}</div>
      <div class="row actions"><button class="btn" data-nav="billing">用量与账单</button></div>`);
    // Reloaded tabs may have been closed before the settlement callback.
    if (state.mode==="offline" || !turn.requestId || !/^[0-9a-f-]{36}$/.test(turn.requestId) ||
        ["settled","released"].includes(turn.row?.status)) return;
    const details=$("#turnBill");
    try {
      const bill=await api("/v1/requests/"+turn.requestId);
      if (bill.request_id!==turn.requestId || bill.model!==turn.model) return;
      if (turn.row?.status==="settled") return;
      turn.row={...turn.row,id:bill.request_id,model:bill.model,status:bill.settlement_status,
        input:bill.usage?.prompt_tokens,output:bill.usage?.completion_tokens,
        amount:bill.charged_micro,ms:turn.row?.ms??"—"};
      remember(t);
      redraw(t,turn);
    } catch {
      if (details.isConnected) details.insertAdjacentHTML("beforeend","<p>暂时无法更新本轮用量，请稍后再查。</p>");
    }
  }

  function action(e) {
    if (page()!=="chat") return;
    const b=e.target.closest("[data-chat],[data-code-copy]");
    if (!b) return;
    const d=b.dataset;
    if (d.codeCopy!=null) return copy(b.closest(".code-block").querySelector("pre code").textContent,b);
    e.preventDefault();
    const t=d.thread && d.thread!==current.id ? threads.get(d.thread) : current;
    if (!t) return;
    const turnId=b.closest("[data-turn]")?.dataset.turn;
    const turn=turnId && t.turns.find(x=>x.id===turnId);
    if (!["models","more","context"].includes(d.chat)) dismissMenu();
    switch (d.chat) {
      case "sidebar": $("#toggle").click();break;
      case "new": newChat();break;
      case "temporary": newChat(current.model,!current.temp);break;
      case "search": search();break;
      case "models": models(b);break;
      case "select": selectModel(d.model);break;
      case "open": activate(t);break;
      case "bottom": scrollDown();break;
      case "more": more(b,t);break;
      case "pin": t.pin=!t.pin; remember(t);drawSide();break;
      case "rename": rename(t);break;
      case "delete": remove(t);break;
      case "export": download(t);break;
      case "mode": $("#environment").click();break;
      case "account": go("billing");break;
      case "file": $("#textFile").click();break;
      case "send": if (busy()) stop(); else submit(); break;
      case "prompt": setDraft(starters[d.exampleIndex][2]);break;
      case "edit": setDraft(turn.prompt);break;
      case "copy": copy(shownText(turn));break;
      case "usage": showUsage(t,turn);break;
      case "context":
        popup(b,`<div class="menu-label">上下文设置</div>${["多轮对话","仅发送本轮"].map((name,i)=>`<button data-chat="scope" data-scope="${i}" role="menuitemradio" aria-checked="${!!i===!!current.isolated}"><span><b>${name}</b><small>${i?"只提交本次输入":"向所选模型发送已完成的历史问答"}</small></span>${!!i===!!current.isolated?icon("Check",16):""}</button>`).join("")}`,"scope-menu");break;
      case "scope": current.isolated=d.scope==="1";remember(current);updateControls();break;
    }
  }
  return {init,show,hide,newChat};
})();
