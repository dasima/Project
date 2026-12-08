import { icon } from './icons.js';
import { tools, samples, plans } from './catalog.js';
import { safe, formatDate, num, media, pageTitle, empty, toolIcon, button, uploadBox, generator, publishView, assetsView, tile, projectCard, result, table, ordersTable } from './views.js';
import { editorView, parseSubtitles, renderVideo } from './editor.js';

const $ = selector => document.querySelector(selector);
const main = $('#main');
const dialog = $('#dialog');
const state = { user: null, caps: {}, jobs: [], assets: [], picked: new Set(), clips: [], filter: 'all', query: '', projectFilter: 'all', task: '', page: '', loading: true, publishingCover: '', exporting: false, balances: [], orders: [], admin: null };
const descriptions = {
  home: { name: '创作工作台', icon: 'home' }, projects: { name: '我的作品', icon: 'clapper', color: 'violet', description: '查看创作任务、草稿和已完成作品' },
  assets: { name: '素材管理', icon: 'folder', color: 'violet', description: '集中管理创作用的图片、视频和音频' },
  publish: { name: '发布中心', icon: 'send' }, apps: { name: '应用中心', icon: 'spark', color: 'pink', description: '为短视频创作准备文案、参考图和封面' },
  billing: { name: '算力与套餐', icon: 'zap', color: 'amber', description: '查看余额、扣费明细和套餐订单' },
  admin: { name: '后台管理', icon: 'settings', color: 'violet', description: '查看用户套餐及余额，管理待支付订单' },
  auth: { name: '账号登录', icon: 'person' }, ...tools,
};
const coreTools = ['original', 'remake', 'director', 'mix', 'avatar', 'editor'];
const currentJobs = () => [...state.jobs.filter(job => coreTools.includes(job.kind)), ...(state.user?.demo ? samples : [])];
const selectedTask = () => state.jobs.find(job => job.id === state.task);
const initials = () => safe(state.user?.name?.slice(0, 1) || '帧');

async function api(path, { method = 'GET', data, raw } = {}) {
  const response = await fetch(path, { method, headers: data ? { 'Content-Type': 'application/json' } : {}, body: raw || (data ? JSON.stringify(data) : undefined) });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || '操作失败，请稍后再试');
  return payload;
}

let toastTimer;
function toast(message) {
  $('#toast').textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('#toast').textContent = ''; }, 3600);
}

function navItem(id) {
  const item = descriptions[id];
  const active = state.page === id || (id === 'apps' && ['describe', 'imagine'].includes(state.page));
  return `<button type="button" class="nav-item ${active ? 'active' : ''}" data-nav="${id}" ${active ? 'aria-current="page"' : ''}>${icon(item.icon, 17)}${item.name}</button>`;
}

function shell() {
  const sidebar = $('#sidebar');
  sidebar.innerHTML = `<button class="brand" data-nav="home" aria-label="帧序首页"><span class="brand-mark">${icon('logo', 26)}</span><span><b>帧序</b><small>FRAME STUDIO</small></span></button>
    <nav aria-label="主导航"><div class="nav-group">${navItem('home')}</div><div class="nav-group"><p class="nav-caption">视频创作</p>${coreTools.map(navItem).join('')}</div><div class="nav-group"><p class="nav-caption">工作空间</p>${['projects', 'assets', 'publish', 'apps'].map(navItem).join('')}</div></nav>
    <div class="sidebar-bottom">${state.user?.role === 'admin' ? navItem('admin') : ''}${navItem('billing')}<button class="sidebar-account" data-action="account"><span class="profile">${initials()}</span><span><strong>${safe(state.user?.name || '登录工作台')}</strong><small>${state.user?.demo ? '个人工作空间 · 体验版' : '个人工作空间'}</small></span>${icon('down', 14)}</button></div>`;
  $('#topbar').innerHTML = `<div class="breadcrumb"><button class="icon-btn plain mobile-open" data-action="menu" aria-label="展开导航">${icon('menu', 19)}</button><span>工作空间</span>${icon('chevron', 12)}<strong>${descriptions[state.page]?.name || descriptions.home.name}</strong></div><div class="top-actions">${state.user ? `<button class="credits-chip" data-nav="billing" aria-label="查看算力余额">${icon('zap', 15)}<b id="credit-total">${num(state.user.credits)}</b><span>算力</span></button><button class="icon-btn" data-action="notifications" aria-label="任务通知">${icon('bell', 18)}</button>${button('新建创作', 'data-nav="original"', 'plus', 'primary')}` : button('登录', 'data-nav="auth"', 'person', 'primary')}</div>`;
}

function home() {
  const projects = currentJobs().slice(0, 4);
  const date = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long', timeZone: 'Asia/Shanghai' }).format(new Date());
  return `<div class="welcome"><div><h1>创作工作台</h1><p>从创意、剪辑到多平台发布，在一个工作空间完成视频制作。</p></div><span class="day">${icon('clock', 14)}${date}</span></div>
    <section class="hero" aria-label="AI 视频创作"><div class="hero-copy"><span class="hero-tag">${icon('spark', 12)} Seed 系列模型</span><h2>把灵感，<span>变成影片。</span></h2><p>上传参考素材、写下想法，让 AI 帮你走到第一版成片。</p><button class="button primary" data-nav="original">${icon('plus', 17)}开始创作${icon('right', 17)}</button></div></section>
    <section class="section"><div class="section-title"><h2>创作工具</h2><button class="text-button" data-nav="apps">更多应用${icon('chevron', 14)}</button></div><div class="tool-grid">${coreTools.map(tile).join('')}</div></section>
    <section class="section"><div class="section-title"><h2>最近作品</h2><button class="text-button" data-nav="projects">查看全部${icon('chevron', 14)}</button></div>${projects.length ? `<div class="projects" id="recent-projects">${projects.map(projectCard).join('')}</div>` : empty('clapper','点击「开始创作」生成第一支视频')}</section>
    <footer class="footer"><span><i></i>${state.user.demo ? '体验工作空间' : '个人工作空间'}</span><span>帧序 · AI 视频工作室</span></footer>`;
}

function projectsView() {
  const filters = { all: '全部作品', completed: '已完成', running: '进行中', draft: '草稿', failed: '失败' };
  const jobs = currentJobs().filter(job => state.projectFilter === 'all' || state.projectFilter === job.status || (state.projectFilter === 'running' && job.status === 'queued'));
  return `${pageTitle(descriptions.projects)}<div class="stack"><div class="tabs">${Object.entries(filters).map(([key, label]) => `<button class="tab ${key === state.projectFilter ? 'active' : ''}" data-project-filter="${key}">${label}</button>`).join('')}</div>${jobs.length ? `<div class="projects" id="project-list">${jobs.map(projectCard).join('')}</div>` : empty('clapper', '当前筛选下没有作品')}</div>`;
}

function billingView() {
  const user = state.user;
  const plan = plans[user.plan]?.name || (user.demo ? '体验版' : '基础账户');
  return `${pageTitle(descriptions.billing)}<div class="stack"><div class="panel stack"><div class="row between wrap"><div><h2>可用算力</h2><div class="balance">${num(user.credits)}</div></div><div><strong>${plan}</strong><p class="hint">${user.expires ? `有效至 ${formatDate(user.expires)}` : user.plan === 'studio' ? '长期权限' : '按任务扣费'}</p></div></div></div><div class="plans">${Object.entries(plans).map(([key, item]) => `<div class="panel stack"><h2 style="margin:0">${item.name}</h2><div class="plan-price">¥${item.amount / 100} <span>${item.days ? '/ 月' : '一次性'}</span></div><p class="muted">包含 ${num(item.credits)} 算力</p>${button('创建订单', `data-plan="${key}"`, 'plus', 'compact')}</div>`).join('')}</div><div class="panel"><h2>算力明细</h2>${table(['项目', '算力变动', '发生时间'], state.balances.map(entry => [safe(entry.reason), `<span class="${entry.amount > 0 ? 'positive' : 'negative'}">${entry.amount > 0 ? '+' : ''}${num(entry.amount)}</span>`, formatDate(entry.created)]), '暂无算力变动')}</div><div class="panel"><h2>我的订单</h2>${ordersTable(state.orders)}</div></div>`;
}

function adminView() {
  const entries = state.admin?.users || [];
  return `${pageTitle(descriptions.admin)}<div class="stack"><div class="panel"><h2>用户</h2>${table(['昵称', '邮箱', '账户权限', '算力余额', '到期时间'], entries.map(user => [safe(user.name), safe(user.email), plans[user.plan]?.name || (user.role === 'admin' ? '管理员' : '基础账户'), num(user.credits), formatDate(user.expires)]), '暂无用户')}</div><div class="panel"><h2>订单管理</h2>${ordersTable(state.admin?.orders || [], true)}</div></div>`;
}

function authView(register = false) {
  return `<div class="panel auth-panel"><form id="auth-form" data-mode="${register ? 'register' : 'login'}" class="stack"><h2 style="margin:0">${register ? '创建帧序账号' : '登录帧序'}</h2>${register ? '<label class="field">昵称<input name="name" maxlength="36" autocomplete="nickname"></label>' : ''}<label class="field">邮箱<input name="email" type="email" autocomplete="email" required></label><label class="field">密码<input name="password" type="password" autocomplete="${register ? 'new-password' : 'current-password'}" ${register ? 'minlength="8"' : ''} maxlength="128" required></label>${register ? '<details><summary>管理员初始化</summary><label class="field">初始化验证码<input type="password" name="adminCode" autocomplete="off"></label></details>' : ''}<div class="form-actions"><button class="button primary" type="submit">${register ? '注册并登录' : '登录'}</button>${button(register ? '已有账号' : '创建账号', `data-action="${register ? 'login' : 'register'}"`, '', 'subtle')}${state.demoAllowed ? button('进入体验版', 'data-action="demo"', '', 'subtle') : ''}</div></form></div>`;
}

function render() {
  shell();
  if (state.loading) { main.innerHTML = '<p class="loading">正在载入工作空间…</p>'; return; }
  const page = state.page;
  if (!state.user || page === 'auth') main.innerHTML = authView(Boolean(state.register));
  else if (page === 'home') main.innerHTML = home();
  else if (page === 'projects') main.innerHTML = projectsView();
  else if (page === 'apps') main.innerHTML = `${pageTitle(descriptions.apps)}<div class="tool-grid">${['describe','imagine'].map(tile).join('')}</div>`;
  else if (page === 'assets') {
    main.innerHTML = `${pageTitle(descriptions.assets)}<div class="stack">${uploadBox()}<label class="search" aria-label="搜索素材">${icon('search', 15)}<input id="asset-search" placeholder="搜索素材名称" value="${safe(state.query)}"></label><div class="stack" id="asset-results">${assetsView(state.assets, state.filter, state.query)}</div></div>`;
  } else if (['mix', 'editor'].includes(page)) {
    main.innerHTML = editorView(page, state.assets, state.clips);
    $('#editor-caption').value = state.caption || '';
    $('#editor-subtitles').value = state.subtitles || '';
    $('#editor-ratio').value = state.ratio || '16:9';
  } else if (page === 'publish') {
    const source = [...state.assets.filter(asset => asset.mime.startsWith('video/')), ...state.jobs.filter(job => job.status === 'completed' && job.result?.videoUrl && job.kind !== 'resolve')];
    main.innerHTML = publishView(source, state.caps.publish, selectedTask());
  } else if (page === 'billing') main.innerHTML = billingView();
  else if (page === 'admin' && state.user.role === 'admin') main.innerHTML = adminView();
  else if (tools[page]) {
    main.innerHTML = generator(page, state.caps[page] && !state.user.demo, state.user.demo, selectedTask());
    refreshPicker();
  } else main.innerHTML = home();
}

function refreshPicker() {
  const picker = $('#asset-picker');
  if (!picker) return;
  const accepts = $('#generator input[type=file]').accept.split(',').map(type => type.split('/')[0]);
  const choices = state.assets.filter(asset => accepts.includes(asset.mime.split('/')[0]));
  picker.innerHTML = choices.length ? choices.map(asset => `<label><input type="checkbox" data-pick="${safe(asset.id)}" ${state.picked.has(asset.id) ? 'checked' : ''}>${safe(asset.name)}</label>`).join('') : '<span class="hint">没有可用素材</span>';
  $('#selection').innerHTML = choices.filter(asset => state.picked.has(asset.id)).map(asset => button(`${safe(asset.name)} ×`, `data-drop-pick="${safe(asset.id)}"`, '', 'compact subtle')).join('');
}

async function dashboard(full = false) {
  if (!state.user) return;
  const previous = selectedTask();
  const current = await api('/api/dashboard');
  Object.assign(state, current);
  if (full) { render(); return; }
  const balance = $('#credit-total');
  if (balance) balance.textContent = num(state.user.credits);
  const task = selectedTask();
  if (task && JSON.stringify(task) !== JSON.stringify(previous)) updateTask(task);
  if ($('#recent-projects')) $('#recent-projects').innerHTML = currentJobs().slice(0, 4).map(projectCard).join('');
  if (state.page === 'projects' && !dialog.open) render();
}

function updateTask(task) {
  if ($('#task-result')) $('#task-result').innerHTML = result(task);
  if (task.status !== 'completed') return;
  if (state.page === 'publish' && task.kind === 'package') {
    const form = $('#publish');
    if (task.result.title) form.elements.title.value = task.result.title;
    if (Array.isArray(task.result.topics)) form.elements.topics.value = task.result.topics.join(' ');
    state.publishingCover = task.result.imageUrl || '';
  }
}

async function enter() {
  const hash = location.hash.slice(1);
  const next = Object.hasOwn(descriptions, hash) ? hash : 'home';
  const page = state.user ? next : 'auth';
  if (state.exporting && state.page !== page) { history.replaceState(null, '', `#${state.page}`); toast('导出完成后可切换页面'); return; }
  if (state.page !== page) {
    state.page = page;
    state.picked.clear();
    state.task = state.jobs.find(job => page === 'publish' ? ['publish', 'package'].includes(job.kind) : job.kind === page)?.id || '';
    state.publishingCover = '';
    window.scrollTo(0, 0);
  }
  if (state.user && page === 'billing') [state.balances, state.orders] = await Promise.all([api('/api/credits'), api('/api/orders')]);
  if (state.user?.role === 'admin' && page === 'admin') state.admin = await api('/api/admin/overview');
  render();
}

function go(page) {
  if (!Object.hasOwn(descriptions, page)) return;
  if (location.hash === `#${page}`) enter().catch(failure => toast(failure.message));
  else location.hash = page;
}

function popup(title, content) {
  dialog.innerHTML = `<div class="dialog-head"><h2 id="dialog-title">${safe(title)}</h2><button class="icon-btn plain" type="button" data-action="close" aria-label="关闭">${icon('close', 20)}</button></div><div class="dialog-grid">${content}</div>`;
  if (!dialog.open) dialog.showModal();
}

function openProject(id) {
  const job = [...state.jobs, ...samples].find(item => item.id === id);
  if (!job) return;
  const preview = job.art ? { ...job, demo: 1, result: { imageUrl: `/media/${job.art}.webp`, videoUrl: job.status === 'completed' ? `/media/${job.art}.webm` : '' } } : job;
  popup(job.title, result(preview));
}

async function authenticate(action, data = {}) {
  const account = await api(`/api/${action}`, { method: 'POST', data });
  Object.assign(state, { clips: [], caption: '', subtitles: '', ratio: '', picked: new Set(), task: '', admin: null });
  state.user = account.user;
  state.register = false;
  if (dialog.open) dialog.close();
  await dashboard();
  go('home');
}

const run = async (control, action) => {
  if (control?.disabled) return;
  if (control) control.disabled = true;
  try { await action(); } catch (failure) { toast(failure.message); }
  finally { if (control) control.disabled = false; }
};

async function submitJob(kind, form) {
  const fields = new FormData(form);
  const data = { ...Object.fromEntries(fields), kind, assets: [...state.picked], requestId: crypto.randomUUID() };
  if (kind === 'remake') data.resolvedId = state.jobs.find(job => job.kind === 'resolve' && job.status === 'completed' && String(data.url).includes(job.input.url))?.id;
  if (kind === 'publish') { data.platforms = fields.getAll('platform'); data.coverUrl = state.publishingCover; }
  const job = await api('/api/jobs', { method: 'POST', data });
  state.jobs = [job, ...state.jobs.filter(item => item.id !== job.id)];
  state.task = job.id;
  updateTask(job);
  await dashboard();
  toast('任务已提交');
}

async function uploadFiles(files) {
  const completed = [];
  const failures = [];
  for (const file of files) {
    try { completed.push(await api(`/api/assets?name=${encodeURIComponent(file.name)}`, { method: 'POST', raw: file })); }
    catch (failure) { failures.push(`${file.name} · ${failure.message}`); }
  }
  state.assets = [...completed, ...state.assets];
  if ($('#generator')) {
    completed.forEach(asset => { if (state.picked.size < 12) state.picked.add(asset.id); });
    refreshPicker();
  } else if ($('#editor-form')) {
    state.clips.push(...completed.filter(asset => /^(image|video)\//.test(asset.mime)).map(clipFrom));
    render();
  } else if (state.page === 'assets') $('#asset-results').innerHTML = assetsView(state.assets, state.filter, state.query);
  toast(failures.length ? failures.join('，') : `已保存 ${completed.length} 个素材`);
}

const clipFrom = asset => ({ ...asset, start: 0, end: asset.mime.startsWith('image/') ? 3 : '' });
async function editorAction(control) {
  if (state.exporting) return;
  const action = control.dataset.editor;
  const index = Number(control.dataset.clip);
  const clips = state.clips;
  if (action === 'add') {
    const asset = state.assets.find(item => item.id === $('#clip-asset').value);
    if (asset) clips.push(clipFrom(asset));
    else return toast('请先选择素材');
  }
  if (action === 'delete') clips.splice(index, 1);
  if (['up', 'down'].includes(action)) {
    const next = index + (action === 'up' ? -1 : 1);
    [clips[index], clips[next]] = [clips[next], clips[index]];
  }
  if (action === 'preview') {
    const clip = clips[index];
    const url = `/media/${safe(clip.id)}`;
    $('#editor-preview').innerHTML = clip.mime.startsWith('image/') ? `<img class="result-preview" src="${url}" alt="${safe(clip.name)}">` : `<video src="${url}" controls playsinline></video>`;
    return;
  }
  if (action === 'export') {
    if (!clips.length) return toast('请先添加至少一个片段');
    state.exporting = true;
    const editor = $('#editor-form');
    const enabled = [...editor.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled)')];
    enabled.forEach(element => { element.disabled = true; });
    try {
      $('#editor-output').innerHTML = '<progress class="editor-progress" max="100" value="0" aria-label="导出进度"></progress><p class="hint">正在导出，请保持页面打开。</p>';
      const subtitles = parseSubtitles(state.subtitles);
      const blob = await renderVideo(clips, state.caption, subtitles, state.ratio || '16:9', $('#editor-preview'), value => { $('.editor-progress').value = value; });
      const url = URL.createObjectURL(blob);
      const file = `帧序-${Date.now()}.${blob.type === 'video/mp4' ? 'mp4' : 'webm'}`;
      $('#editor-output').innerHTML = `<div class="form-actions"><a class="button primary" href="${url}" download="${file}">${icon('downFile', 16)}下载视频</a>${button('存入素材库', 'id="save-edit"', 'folder', 'subtle')}</div>`;
      $('#save-edit').addEventListener('click', event => run(event.currentTarget, async () => {
        const asset = await api(`/api/assets?name=${encodeURIComponent(file)}`, { method: 'POST', raw: blob });
        state.assets.unshift(asset);
        $('#save-edit').remove();
        toast('已存入素材库');
      }));
    } catch (failure) { $('#editor-output').innerHTML = ''; throw failure; }
    finally { state.exporting = false; enabled.forEach(element => { element.disabled = false; }); }
    return;
  }
  render();
}

document.addEventListener('click', event => {
  const control = event.target.closest('button');
  if (!control) return;
  const { nav, action, project, filter, projectFilter, dropPick, asset, remove, plan, settle, editor } = control.dataset;
  if (nav) { if (dialog.open) dialog.close(); go(nav); }
  if (project) openProject(project);
  if (action === 'menu') $('#sidebar').classList.toggle('open');
  if (action === 'close') dialog.close();
  if (action === 'notifications') popup('任务通知', state.jobs.length ? state.jobs.slice(0, 8).map(job => `<div class="row between"><button class="text-button" data-project="${safe(job.id)}">${safe(job.title)}</button><span class="hint">${formatDate(job.created)}</span></div>`).join('') : empty('bell', '暂无任务通知'));
  if (action === 'account') popup('工作空间账号', `<div class="row"><span class="profile">${initials()}</span><div><strong>${safe(state.user?.name || '未登录')}</strong><p class="hint">${state.user?.demo ? '体验账户' : safe(state.user?.email)}</p></div></div><div class="form-actions">${state.user?.demo ? button('登录或注册', 'data-nav="auth"', 'person', 'primary') : ''}${state.user ? button('退出登录', 'data-action="logout"', 'logout', 'subtle') : button('登录', 'data-nav="auth"', 'person', 'primary')}</div>`);
  if (['login', 'register'].includes(action)) { state.register = action === 'register'; render(); }
  if (action === 'demo') run(control, () => authenticate('demo'));
  if (action === 'logout') run(control, async () => {
    await api('/api/logout', { method: 'POST' });
    sessionStorage.setItem('frame-no-auto-demo', '1');
    Object.assign(state, { user: null, jobs: [], assets: [], clips: [], caption: '', subtitles: '', ratio: '', orders: [], balances: [], admin: null });
    dialog.close(); go('auth');
  });
  if (['script','resolve','package'].includes(action)) run(control, () => submitJob(action, action === 'package' ? $('#publish') : $('#generator')));
  if (filter) { state.filter = filter; $('#asset-results').innerHTML = assetsView(state.assets, state.filter, state.query); }
  if (projectFilter) { state.projectFilter = projectFilter; render(); }
  if (dropPick) { state.picked.delete(dropPick); refreshPicker(); }
  if (asset) {
    const item = state.assets.find(entry => entry.id === asset);
    const url = media(`/media/${asset}`);
    if (item) popup(item.name, `${item.mime.startsWith('image/') ? `<img src="${url}" class="result-preview" alt="${safe(item.name)}">` : item.mime.startsWith('video/') ? `<video src="${url}" class="result-preview" controls></video>` : `<audio src="${url}" controls></audio>`}<a class="button" href="${url}" download="${safe(item.name)}">${icon('downFile',16)}下载素材</a>`);
  }
  if (remove) popup('删除素材', `<p class="muted">删除后，此素材将从素材库移除。</p>${button('确认删除', `data-confirm-remove="${safe(remove)}"`, 'trash', 'danger')}`);
  if (control.dataset.confirmRemove) run(control, async () => { await api(`/api/assets/${control.dataset.confirmRemove}`, { method: 'DELETE' }); dialog.close(); await dashboard(true); toast('已删除素材'); });
  if (plan) run(control, async () => {
    const order = await api('/api/orders', { method: 'POST', data: { plan } });
    state.orders.unshift(order); render();
    popup('订单已创建', `<p class="muted">${plans[plan].name} · ¥${order.amount / 100}</p><p class="hint">订单待支付。管理员核对收款后开通套餐并充值算力。</p>${button('知道了','data-action="close"','check','primary')}`);
  });
  if (settle) popup('确认收款', `<p class="muted">请在核对实际收款后确认。确认后将开通套餐并充值算力。</p>${button('确认已收款', `data-confirm-settle="${safe(settle)}"`, 'check', 'primary')}`);
  if (control.dataset.confirmSettle) run(control, async () => { await api('/api/admin/settle', { method: 'POST', data: { id: control.dataset.confirmSettle } }); dialog.close(); await enter(); toast('收款已确认'); });
  if (editor) run(control, () => editorAction(control));
});

document.addEventListener('submit', event => {
  const form = event.target;
  if (!['generator','publish','auth-form'].includes(form.id)) return;
  event.preventDefault();
  run(event.submitter, () => form.id === 'auth-form' ? authenticate(form.dataset.mode, Object.fromEntries(new FormData(form))) : submitJob(form.id === 'publish' ? 'publish' : form.dataset.kind, form));
});
document.addEventListener('change', event => {
  const input = event.target;
  if (input.hasAttribute('data-upload') && input.files.length) void run(input, () => uploadFiles([...input.files])).finally(() => { input.value = ''; });
  if (input.dataset.pick) {
    if (!input.checked) state.picked.delete(input.dataset.pick);
    else if (state.picked.size < 12) state.picked.add(input.dataset.pick);
    else toast('单次任务最多选择 12 个素材');
    refreshPicker();
  }
  if (input.id === 'editor-ratio') state.ratio = input.value;
  if (input.name === 'sourceId') state.publishingCover = '';
});
document.addEventListener('dragover', event => {
  if (event.target.closest('.upload-box')) event.preventDefault();
});
document.addEventListener('drop', event => {
  const input = event.target.closest('.upload-box')?.querySelector('input');
  if (!input) return;
  event.preventDefault();
  if (input.disabled) return;
  const allowed = input.accept.split(',').map(type => type.split('/')[0]);
  const files = [...event.dataTransfer.files].filter(file => !file.type || allowed.includes(file.type.split('/')[0]));
  if (files.length) run(input, () => uploadFiles(files));
  else toast('该入口不支持所选素材类型');
});
document.addEventListener('input', event => {
  const { id, dataset, value } = event.target;
  if (id === 'asset-search') { state.query = value; $('#asset-results').innerHTML = assetsView(state.assets, state.filter, state.query); }
  if (id === 'editor-caption') state.caption = value;
  if (id === 'editor-subtitles') state.subtitles = value;
  if (dataset.start !== undefined) state.clips[Number(dataset.start)].start = value;
  if (dataset.end !== undefined) state.clips[Number(dataset.end)].end = value;
});
window.addEventListener('hashchange', () => enter().catch(failure => toast(failure.message)));
setInterval(() => {
  if (state.user && state.jobs.some(job => ['queued','running'].includes(job.status))) dashboard().catch(failure => toast(failure.message));
}, 2000);

async function boot() {
  render();
  const session = await api('/api/session');
  Object.assign(state, { user: session.user, demoAllowed: session.demoAllowed, caps: session.capabilities });
  if (!state.user && state.demoAllowed && !sessionStorage.getItem('frame-no-auto-demo') && location.hash !== '#auth') state.user = (await api('/api/demo', { method: 'POST', data: {} })).user;
  if (state.user) await dashboard();
  state.loading = false;
  await enter();
}
boot().catch(failure => { state.loading = false; render(); toast(failure.message); });
