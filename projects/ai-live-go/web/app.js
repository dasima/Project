const byId = (id) => document.getElementById(id);
const labels = {admin: "管理员", channel: "渠道", customer: "客户"};
const states = {live: "播报中", paused: "已暂停", stopped: "已结束"};
const state = {
  user: null, page: "", room: "", view: null, interval: 0, generation: 0,
  cursor: 0, playing: false, activeAudio: false
};
const dateFormat = new Intl.DateTimeFormat("zh-CN", {dateStyle: "short", timeStyle: "medium"});
const numberFormat = new Intl.NumberFormat("zh-CN");

function element(tag, text, classes) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (classes) node.className = classes;
  return node;
}

function notice(message, error = false) {
  const banner = byId("notice");
  banner.textContent = message;
  banner.className = error ? "error" : "";
  banner.hidden = !message;
}

async function request(path, method = "GET", body) {
  const options = {method};
  if (method !== "GET") {
    options.headers = {"Content-Type": "application/json"};
    options.body = JSON.stringify(body ?? {});
  }
  const response = await fetch("/api" + path, options);
  if (response.status === 204) return null;
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && state.user && path !== "/login") showLogin();
    throw new Error(data.error || "请求失败");
  }
  return data;
}

function showLogin() {
  closeRoom();
  state.user = null;
  state.page = "";
  byId("shell").hidden = true;
  byId("login-view").hidden = false;
}

function setBalance(amount) {
  const badge = byId("balance");
  badge.hidden = state.user.role === "admin";
  badge.textContent = "可用算力 " + numberFormat.format(amount ?? state.user.balance) + " 点";
}

async function start() {
  const user = await request("/me");
  state.user = user;
  byId("login-view").hidden = true;
  byId("shell").hidden = false;
  byId("profile-name").textContent = user.name;
  byId("context").textContent = user.demo ? labels[user.role] + " · 本地演示" : labels[user.role];
  setBalance();
  const pages = user.role === "customer" ? [["rooms", "直播间"], ["ledger", "算力流水"]] :
    [["overview", "运营总览"], ["accounts", "账号与算力"], ["ledger", "算力流水"]];
  if (user.role === "admin") pages.push(["rules", "话术规则"]);
  byId("nav").replaceChildren(...pages.map(([name, title]) => {
    const link = button(title, () => navigate(name, title));
    link.dataset.page = name;
    return link;
  }));
  await navigate(...pages[0]);
}

function button(label, action, classes) {
  const node = element("button", label, classes);
  node.type = "button";
  node.addEventListener("click", async () => {
    node.disabled = true;
    try { await action(); }
    catch (error) { notice(error.message, true); }
    finally { node.disabled = false; }
  });
  return node;
}

function bindForm(id, handler) {
  byId(id).addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = form.querySelector('button[type="submit"], button:not([type])');
    submit.disabled = true;
    try { await handler(Object.fromEntries(new FormData(form)), form); }
    catch (error) { notice(error.message, true); }
    finally { submit.disabled = false; }
  });
}

async function navigate(page, title) {
  closeRoom();
  notice("");
  state.page = page;
  const generation = state.generation;
  byId("title").textContent = title;
  for (const item of byId("nav").querySelectorAll("button")) {
    if (item.dataset.page === page) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
  const data = await request({overview: "/stats", accounts: "/accounts", ledger: "/ledger", rooms: "/rooms", rules: "/rules"}[page]);
  if (generation !== state.generation) return;
  if (state.user.role !== "admin") {
    const current = await request("/me");
    if (generation !== state.generation) return;
    state.user = current;
    setBalance(current.balance);
  }
  const content = byId("content");
  content.replaceChildren();
  ({overview, accounts, ledger, rooms, rules})[page](content, data);
}

function overview(content, stats) {
  const cards = element("div", undefined, "metrics");
  const fields = [
    ["customers", "客户账号"], ["channels", "渠道账号"], ["rooms", "直播间"], ["liveRooms", "正在播报"],
    ["sessions", "播报场次"], ["liveSeconds", "累计播报时长（秒）"],
    ["segments", "生成话术段数"], ["creditsUsed", "消耗算力点数"]
  ];
  for (const [key, label] of fields) {
    const card = element("section", undefined, "card");
    card.append(element("p", label, "muted"), element("strong", numberFormat.format(stats[key])));
    cards.append(card);
  }
  content.append(cards);
}

function table(target, headers, rows, empty) {
  if (!rows.length) {
    target.append(element("p", empty, "muted"));
    return;
  }
  const wrap = element("div", undefined, "table-wrap");
  const table = element("table");
  const heading = table.createTHead().insertRow();
  for (const title of headers) heading.append(element("th", title));
  const body = table.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) {
      const cell = row.insertCell();
      if (value instanceof Node) cell.append(value);
      else cell.textContent = value;
    }
  }
  wrap.append(table);
  target.append(wrap);
}

function accounts(content, list) {
  const root = state.user.role === "admin";
  content.innerHTML = `
    <div class="split">
      <section class="card"><h2>开通账号</h2>
        <form class="fields" id="account-form">
          <div class="double"><label>账号<input name="username" pattern="[A-Za-z0-9][A-Za-z0-9_.\\-]{2,39}" required></label>
          <label>名称<input name="name" maxlength="60" required></label></div>
          <label>初始密码<input type="password" name="password" autocomplete="new-password" minlength="12" maxlength="128" required></label>
          <div class="double" id="account-role-fields">
            <label>角色<select name="role"><option value="customer">客户</option><option value="channel">渠道</option></select></label>
            <label id="parent-field">归属渠道<select name="parent"><option value="">直营客户</option></select></label>
          </div>
          <button class="primary">开通账号</button>
        </form>
      </section>
      <section class="card"><h2>分配算力</h2>
        <form class="fields" id="credit-form">
          <label>接收账号<select name="to" required></select></label>
          <label>点数<input name="amount" type="number" required min="1" max="1000000000"></label>
          <button class="primary">分配算力</button>
        </form>
      </section>
    </div>
    <section class="card" id="account-list"><h2>账号列表</h2></section>
    <dialog id="reset-dialog" aria-labelledby="reset-title">
      <form id="reset-form" class="fields">
        <h2 id="reset-title">重置密码</h2>
        <label>新密码<input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="128" required></label>
        <div class="actions"><button class="primary">保存新密码</button><button type="button" id="reset-cancel">取消</button></div>
        <p id="reset-error" class="error" role="alert"></p>
      </form>
    </dialog>`;
  const accountForm = byId("account-form");
  const creditForm = byId("credit-form");
  const dialog = byId("reset-dialog");
  const resetForm = byId("reset-form");
  let resetTarget;
  byId("reset-cancel").addEventListener("click", () => dialog.close());
  resetForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = resetForm.querySelector("button");
    submit.disabled = true;
    try {
      await request("/accounts/" + resetTarget, "PATCH", {password: resetForm.elements.password.value});
      resetForm.reset();
      dialog.close();
      notice("密码已重置，原登录会话已失效");
    } catch (error) {
      byId("reset-error").textContent = error.message;
    } finally { submit.disabled = false; }
  });
  byId("account-role-fields").hidden = !root;
  for (const user of list) {
    if (root && user.role === "channel" && !user.disabled) {
      accountForm.elements.parent.add(new Option(user.name, user.id));
    }
    if (user.id !== state.user.id && !user.disabled && user.role !== "admin") {
      creditForm.elements.to.add(new Option(user.name + " · " + labels[user.role], user.id));
    }
  }
  if (!creditForm.elements.to.options.length) {
    creditForm.querySelector("button").disabled = true;
    creditForm.elements.to.add(new Option("请先开通可接收算力的账号", ""));
  }
  accountForm.elements.role.addEventListener("change", () => {
    const channel = accountForm.elements.role.value === "channel";
    byId("parent-field").hidden = channel;
    if (channel) accountForm.elements.parent.value = "";
  });
  bindForm("account-form", async (input) => {
    await request("/accounts", "POST", input);
    await navigate("accounts", "账号与算力");
    notice("账号已开通");
  });
  let pendingCredit;
  bindForm("credit-form", async ({to, amount}) => {
    const signature = to + ":" + amount;
    if (pendingCredit?.signature !== signature) {
      const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
      pendingCredit = {signature, key};
    }
    await request("/credits", "POST", {to, amount: Number(amount), key: pendingCredit.key});
    pendingCredit = null;
    await navigate("accounts", "账号与算力");
    notice("算力已分配");
  });
  const names = new Map(list.map((user) => [user.id, user.name]));
  table(byId("account-list"), ["名称", "账号", "角色", "归属", "余额", "状态", "操作"], list.map((user) => {
    const actions = element("div");
    if (user.id !== state.user.id && user.role !== "admin") {
      actions.append(button(user.disabled ? "启用" : "停用", async () => {
        await request("/accounts/" + user.id, "PATCH", {disabled: !user.disabled});
        await navigate("accounts", "账号与算力");
        notice(user.disabled ? "账号已启用" : "账号已停用");
      }));
      actions.append(button("重置密码", () => {
        resetTarget = user.id;
        resetForm.reset();
        byId("reset-error").textContent = "";
        byId("reset-title").textContent = "重置密码 · " + user.name;
        dialog.showModal();
      }));
    }
    return [user.name, user.username, labels[user.role], names.get(user.parent) || "—",
      numberFormat.format(user.balance), user.disabled ? "停用" : "启用", actions];
  }), "暂无账号");
}

function ledger(content, items) {
  const panel = element("section", undefined, "card");
  panel.append(element("h2", "最近 100 条记录"));
  const types = {grant: "管理员分配", transfer: "渠道分配", usage: "播报扣减"};
  table(panel, ["时间", "类型", "点数", "方向"], items.map((item) => [
    dateFormat.format(new Date(item.at)), types[item.kind], numberFormat.format(item.amount),
    item.from === state.user.id ? "支出" : item.to === state.user.id ? "收入" : "所辖账号"
  ]), "暂无算力流水");
  content.append(panel);
}

function rules(content, data) {
  content.innerHTML = `
    <section class="card"><h2>播报内容规则</h2>
      <form id="rules-form" class="fields">
        <label>屏蔽词（每行一个）<textarea name="blocked" rows="5"></textarea></label>
        <label>发音替换（每行填写“原词=替换词”）<textarea name="pronounce" rows="5"></textarea></label>
        <div><button class="primary">保存规则</button></div>
      </form>
    </section>`;
  const form = byId("rules-form");
  form.elements.blocked.value = (data.blockedWords ?? []).join("\n");
  form.elements.pronounce.value = Object.entries(data.pronunciations ?? {}).map(([word, value]) => word + "=" + value).join("\n");
  bindForm("rules-form", async ({blocked, pronounce}) => {
    const lines = (value) => value.split("\n").map((line) => line.trim()).filter(Boolean);
    const entries = lines(pronounce).map((line) => {
      const separator = line.indexOf("=");
      if (separator < 1) throw new Error("请输入“原词=替换词”");
      return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
    });
    await request("/rules", "PUT", {blockedWords: lines(blocked), pronunciations: Object.fromEntries(entries)});
    notice("规则已保存");
  });
}

function badge(status) {
  return element("span", states[status], "badge " + status);
}

function rooms(content, items) {
  content.innerHTML = `
    <section class="card"><h2>直播间列表</h2><div id="room-list" class="room-list"></div></section>
    <section class="card" id="room-panel" hidden><div class="room-top">
      <div class="room-meta"><h2 id="room-name"></h2><p id="room-meta" class="muted"></p></div>
      <div id="room-status"></div>
    </div><div id="room-actions" class="actions"></div><p id="room-reason" class="error" role="status"></p>
    <audio id="audio" controls preload="none" hidden></audio>
    <div id="transcript" class="transcript"></div></section>
    <section class="card" id="room-editor"><h2 id="room-form-title">创建直播间</h2>
      <form id="room-form" class="fields">
        <div class="double"><label>直播间名称<input name="name" maxlength="60" required></label>
        <label>商品名称<input name="product" maxlength="100" required></label></div>
        <label>商品资料<textarea name="facts" rows="3" maxlength="3000" placeholder="填写可用于讲解的规格、卖点和使用场景"></textarea></label>
        <div class="double"><label>播报模式<select name="mode"><option value="speech">语音播报</option><option value="prompt">仅提词</option></select></label>
        <label>间隔（秒）<input name="interval" type="number" value="15" min="5" max="300" required></label></div>
        <label>音色标识<input name="voice" placeholder="留空使用服务端默认音色"></label>
        <div class="actions"><button class="primary" id="room-save">创建直播间</button><button type="button" id="room-cancel" hidden>取消编辑</button></div>
      </form>
    </section>`;
  const form = byId("room-form");
  form.dataset.room = "";
  byId("room-cancel").addEventListener("click", resetRoomForm);
  for (const item of items) {
    const control = button(item.name, () => selectRoom(item.id), "room-choice");
    control.dataset.room = item.id;
    control.append(badge(item.status));
    byId("room-list").append(control);
  }
  if (!items.length) byId("room-list").append(element("p", "创建直播间后即可试播。", "muted"));
  bindForm("room-form", async (input) => {
    input.interval = Number(input.interval);
    const id = form.dataset.room;
    const result = await request(id ? "/rooms/" + id : "/rooms", id ? "PATCH" : "POST", input);
    await navigate("rooms", "直播间");
    await selectRoom(result.id);
    notice(id ? "直播间配置已保存" : "直播间已创建");
  });
}

function resetRoomForm() {
  const form = byId("room-form");
  form.reset();
  form.dataset.room = "";
  byId("room-form-title").textContent = "创建直播间";
  byId("room-save").textContent = "创建直播间";
  byId("room-cancel").hidden = true;
}

function editRoom() {
  const form = byId("room-form");
  const item = state.view;
  form.dataset.room = item.id;
  for (const field of ["name", "product", "facts", "mode", "interval", "voice"]) form.elements[field].value = item[field];
  byId("room-form-title").textContent = "编辑直播间";
  byId("room-save").textContent = "保存设置";
  byId("room-cancel").hidden = false;
  form.elements.name.focus();
}

function closeRoom() {
  clearInterval(state.interval);
  stopPlayback();
  state.room = "";
  state.view = null;
  state.generation++;
}

async function selectRoom(id) {
  closeRoom();
  state.room = id;
  state.cursor = 0;
  for (const control of byId("room-list").querySelectorAll("button")) {
    control.setAttribute("aria-current", String(control.dataset.room === id));
  }
  const generation = state.generation;
  let busy = false;
  async function refresh() {
    if (busy) return;
    busy = true;
    try {
      const item = await request("/rooms/" + id);
      if (generation !== state.generation) return;
      updateRoom(item);
    } catch (error) {
      if (generation === state.generation) notice(error.message, true);
    } finally { busy = false; }
  }
  await refresh();
  if (generation === state.generation) state.interval = setInterval(refresh, 1200);
}

function updateRoom(item) {
  const previous = state.view;
  state.view = item;
  byId("room-panel").hidden = false;
  byId("room-name").textContent = item.name;
  byId("room-meta").textContent = item.product + " · " + (item.mode === "speech" ? "语音播报" : "仅提词");
  byId("room-reason").textContent = item.reason ?? "";
  byId("room-status").replaceChildren(badge(item.status));
  setBalance(item.balance);
  const choice = Array.from(byId("room-list").querySelectorAll("button")).find((node) => node.dataset.room === item.id);
  if (choice) choice.replaceChildren(document.createTextNode(item.name), badge(item.status));
  if (!previous || previous.status !== item.status || previous.mode !== item.mode) roomActions(item);
  if (!previous || previous.nextSeq !== item.nextSeq || previous.firstSeq !== item.firstSeq) {
    const parts = [...(item.segments ?? [])].reverse().slice(0, 12);
    byId("transcript").replaceChildren(...parts.map((part) => {
      const paragraph = element("p", part.text);
      paragraph.append(element("time", dateFormat.format(new Date(part.created))));
      return paragraph;
    }));
  }
  tryPlayback();
}

function roomActions(item) {
  const action = (text, command, classes) => button(text, async () => {
    const result = await request("/rooms/" + item.id + "/commands", "POST", {action: command});
    if (state.room !== item.id) return;
    if (command !== "resume") stopPlayback();
    if (command === "start") state.cursor = result.firstSeq - 1;
    notice(({start: "播报已启动", pause: "播报已暂停", resume: "播报已继续", stop: "播报已结束"})[command]);
  }, classes);
  const controls = [];
  if (item.status === "stopped") {
    controls.push(action("开始播报", "start", "primary"), button("编辑配置", editRoom));
  } else {
    controls.push(item.status === "live" ? action("暂停", "pause") : action("继续", "resume", "primary"));
    controls.push(action("结束播报", "stop"));
  }
  if (item.mode === "speech" && item.status !== "paused") {
    controls.push(button(state.playing ? "关闭本机播放" : "播放语音", () => {
      if (state.playing) {
        stopPlayback();
      } else {
        state.playing = true;
        const parts = state.view.segments ?? [];
        if (!state.cursor && parts.length) state.cursor = parts.at(-1).seq - 1;
        tryPlayback();
      }
      roomActions(state.view);
    }));
  }
  byId("room-actions").replaceChildren(...controls);
}

function stopPlayback() {
  state.playing = false;
  state.activeAudio = false;
  const player = byId("audio");
  if (player) {
    player.onended = null;
    player.onerror = null;
    player.pause();
    player.removeAttribute("src");
    player.load();
    player.hidden = true;
  }
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
}

function tryPlayback() {
  const item = state.view;
  if (!state.playing || !item || item.status === "paused" || state.activeAudio) return;
  const part = (item.segments ?? []).find((segment) => segment.seq > state.cursor);
  if (!part) return;
  const player = byId("audio");
  if (!player.paused || window.speechSynthesis?.speaking || window.speechSynthesis?.pending) return;
  if (part.audio) {
    state.activeAudio = true;
    player.hidden = false;
    player.src = "/api/rooms/" + item.id + "/audio/" + part.seq;
    player.onended = () => {
      state.activeAudio = false;
      tryPlayback();
    };
    player.onerror = () => {
      stopPlayback();
      roomActions(state.view);
      notice("无法载入本段音频，剩余话术仍可查看。", true);
    };
    state.cursor = part.seq;
    player.play().catch(() => {
      if (state.view?.id !== item.id || !state.playing) return;
      notice("自动播放受到浏览器限制，请使用音频控件开始播放。", true);
    });
  } else if (state.user.demo && "speechSynthesis" in window) {
    const spoken = new SpeechSynthesisUtterance(part.text);
    spoken.lang = "zh-CN";
    spoken.onend = tryPlayback;
    spoken.onerror = () => {
      if (state.playing) notice("本机语音不可用，请检查系统是否安装中文语音。", true);
    };
    state.cursor = part.seq;
    window.speechSynthesis.speak(spoken);
  } else {
    notice("本机缺少演示语音能力，请使用真实语音接口。", true);
  }
}

byId("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector("button");
  submit.disabled = true;
  byId("login-error").textContent = "";
  try {
    await request("/login", "POST", Object.fromEntries(new FormData(form)));
    form.reset();
    await start();
  } catch (error) { byId("login-error").textContent = error.message; }
  finally { submit.disabled = false; }
});
byId("logout").addEventListener("click", async () => {
  try { await request("/logout", "POST"); showLogin(); }
  catch (error) { notice(error.message, true); }
});
start().catch((error) => {
  showLogin();
  if (error.message !== "请重新登录") byId("login-error").textContent = error.message;
});
