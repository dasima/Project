import './icons.js';

const $ = id => document.getElementById(id);
const icon = name => '<desk-icon name="' + name + '"></desk-icon>';
const safe = value => String(value ?? '').replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const statuses = { waiting: '待回复', active: '处理中', resolved: '已解决' };
const platforms = { pdd: '拼多多', douyin: '抖店' };
const colors = ['peach', 'lilac', 'mint', 'sky', 'lemon', 'rose', 'slate'];
const drafts = new Map();
const suggestions = new Map();
const pendingSends = new Map();
const state = {
  workspace: null, selected: '', record: null, page: 'inbox', status: 'all', channel: 'all',
  query: '', loading: false, generating: new Set(), sequence: 0, overviewSequence: 0,
};
const timeZone = 'Asia/Shanghai';
const timeFormat = new Intl.DateTimeFormat('zh-CN', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dateFormat = new Intl.DateTimeFormat('zh-CN', { timeZone, month: 'long', day: 'numeric' });
const fullDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const dayKey = new Intl.DateTimeFormat('sv-SE', { timeZone });
const money = amount => new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' }).format(amount);
const threadUrl = (id, suffix = '') => '/api/conversations/' + encodeURIComponent(id) + suffix;

let toastTimeout;
function toast(message, problem = false) {
  const output = $('toast');
  output.textContent = message;
  output.classList.toggle('problem', problem);
  output.hidden = false;
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => { output.hidden = true; }, 4200);
}

async function api(url, method = 'GET', data) {
  const response = await fetch(url, {
    method, cache: 'no-store',
    headers: data && { 'content-type': 'application/json' },
    body: data && JSON.stringify(data),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || '暂时无法完成操作，请重试。');
  }
  return response.json();
}

function avatar(record, extra = '') {
  const color = colors.includes(record.color) ? record.color : 'slate';
  return '<span class="avatar ' + color + ' ' + extra + '">' + safe(Array.from(record.name)[0]) + '</span>';
}

function channelTag(platform) {
  return '<span class="channel-tag ' + (platform === 'pdd' ? 'pdd' : 'douyin') + '">' +
    (platform === 'pdd' ? '<span class="platform-symbol">拼</span>' : icon('music')) +
    safe(platforms[platform]) + '</span>';
}

const getChannel = platform => state.workspace?.channels.find(channel => channel.id === platform);

function metrics() {
  const all = state.workspace?.conversations ?? [];
  const cards = [
    ['waiting', 'clock', '待回复会话', all.filter(item => item.status === 'waiting').length, 'amber'],
    ['active', 'chat', '处理中会话', all.filter(item => item.status === 'active').length, 'blue'],
    ['resolved', 'check', '已解决会话', all.filter(item => item.status === 'resolved').length, 'green'],
    ['settings', 'spark', 'Dify 建议回复', { configured: '已配置', demo: '演示模式', pending: '待配置' }[state.workspace?.dify], 'violet'],
  ];
  $('metrics').innerHTML = cards.map(([action, glyph, label, value, color]) =>
    '<button type="button" class="metric ' + color + '" data-metric="' + action + '">' +
    '<span class="metric-icon">' + icon(glyph) + '</span><span class="metric-text"><span>' + label +
    '</span><strong class="' + (action === 'settings' ? 'metric-word' : '') + '">' +
    safe(state.workspace ? value : '—') + '</strong></span>' + icon('chevron') + '</button>').join('');
}

function filteredThreads() {
  const terms = state.query.trim().toLocaleLowerCase();
  return (state.workspace?.conversations ?? []).filter(record =>
    (state.status === 'all' || state.status === record.status) &&
    (state.channel === 'all' || state.channel === record.platform) &&
    (!terms || [record.name, record.shop, record.order?.id, record.latest?.text, record.customerId].some(
      value => value?.toLocaleLowerCase().includes(terms))));
}

function listTime(value) {
  if (state.workspace?.mode === 'demo' && dayKey.format(new Date(value)) === '2026-12-09') {
    return timeFormat.format(new Date(value));
  }
  return dayKey.format(new Date(value)) === dayKey.format(new Date()) ?
    timeFormat.format(new Date(value)) : dateFormat.format(new Date(value));
}

function renderList() {
  const visible = filteredThreads();
  document.querySelectorAll('#filters button').forEach(button =>
    button.setAttribute('aria-pressed', String(button.dataset.status === state.status)));
  $('threads').innerHTML = visible.length ? visible.map(record => {
    const current = record.id === state.selected;
    return '<button class="thread' + (current ? ' is-selected' : '') + '" data-thread="' + safe(record.id) +
      '"' + (current ? ' aria-current="true"' : '') + '>' + avatar(record) +
      '<span class="thread-main"><span class="thread-name-line"><strong>' + safe(record.name) +
      '</strong><time>' + safe(listTime(record.updatedAt)) + '</time></span>' +
      '<span class="thread-preview">' + safe(record.latest?.text ?? '暂无消息') + '</span>' +
      '<span class="thread-meta">' + channelTag(record.platform) +
      (record.unread ? '<span class="unread" aria-label="' + record.unread + ' 条未读">' + Math.min(99, record.unread) + '</span>' : '') +
      '</span></span></button>';
  }).join('') : '<div class="small-empty">' + icon('inbox') +
    '<p>' + (state.workspace ? '没有匹配的会话' : '正在载入会话') + '</p></div>';
}

function renderSuggestion() {
  const record = state.record;
  if (!record) return;
  const loading = state.generating.has(record.id);
  const suggestion = suggestions.get(record.id);
  const available = state.workspace?.dify !== 'pending';
  $('suggestion').innerHTML =
    '<div class="suggestion-head"><div class="suggestion-title"><span class="suggestion-icon">' + icon('spark') +
    '</span><strong>Dify 建议回复</strong>' + (suggestion?.source === 'demo' ? '<span class="demo-label">演示</span>' : '') +
    '</div><div class="suggestion-actions">' +
    (available ? '<button class="button button-ai" type="button" data-action="suggest"' +
      (loading ? ' disabled' : '') + '>' + (loading ? '生成中…' : suggestion ? icon('refresh') + ' 重试生成' : '生成建议') + '</button>' :
      '<button class="button button-ai" type="button" data-action="settings">查看配置</button>') +
    (suggestion ? '<button class="button button-ai use-ai" type="button" data-action="apply">采用建议</button>' : '') +
    '</div></div>' + (suggestion ?
      '<p class="suggestion-text">' + safe(suggestion.text) + '</p>' :
      '<p class="suggestion-text">' + (available ? '根据会话和订单生成草稿，由客服确认后发送。' : '配置已发布的 Dify 工作流后可生成草稿。') + '</p>');
}

function renderMessages() {
  const record = state.record;
  let previousDay;
  $('messages').innerHTML = record.messages.map(message => {
    const sentAt = new Date(message.at);
    const key = dayKey.format(sentAt);
    const isDemoDay = state.workspace.mode === 'demo' && key === '2026-12-09';
    const divider = previousDay === key ? '' : '<div class="date-divider"><span>' +
      safe(key === dayKey.format(new Date()) || isDemoDay ? '今天' : dateFormat.format(sentAt)) + '</span></div>';
    previousDay = key;
    const agent = message.author === 'agent';
    return divider + '<article class="message ' + (agent ? 'outgoing' : 'incoming') + '">' +
      (agent ? '<span class="avatar agent-avatar">客</span>' : avatar(record)) +
      '<div class="message-content"><div class="message-meta"><strong>' +
      (agent ? '客服专员' : safe(record.name)) + '</strong><time datetime="' + safe(message.at) + '">' +
      safe(timeFormat.format(sentAt)) + '</time></div><div class="bubble">' + safe(message.text) + '</div></div></article>';
  }).join('');
  requestAnimationFrame(() => { $('messages').scrollTop = $('messages').scrollHeight; });
}

function orderCard(order, clickable = true) {
  const image = ['headphones', 'lamp', 'bottle'].includes(order.image) ?
    '<img class="product-image" src="/assets/' + order.image + '.webp" alt="">' :
    '<span class="product-image product-placeholder">' + icon('box') + '</span>';
  return '<div class="order-card"><div class="order-top"><span>订单编号</span><span class="order-status">' + safe(order.status) +
    '</span></div><div class="order-number"><strong>' + safe(order.id) +
    '</strong><button class="icon-button" data-copy="' + safe(order.id) + '" aria-label="复制订单编号" title="复制订单编号">' + icon('copy') + '</button></div>' +
    '<div class="product">' + image + '<div><strong>' + safe(order.product) + '</strong><small>' +
    safe(order.variant) + (order.variant ? ' × ' : '× ') + order.quantity + '</small></div></div>' +
    '<div class="order-foot"><time>' + safe(fullDate.format(new Date(order.at))) + '</time><strong>' +
    safe(money(order.amount)) + '</strong></div></div>' +
    (clickable ? '<button class="button button-outline full-button" data-action="view-order">查看订单详情 ' + icon('chevron') + '</button>' : '');
}

function logistics(order) {
  if (!order?.carrier && !order?.progress) return '';
  return '<section class="logistics"><h3>' + icon('truck') + ' 物流信息</h3>' +
    (order.carrier ? '<div class="logistics-line"><strong>' + safe(order.carrier) + '</strong>' +
      (order.tracking ? '<span>' + safe(order.tracking) + '</span><button class="icon-button" data-copy="' +
        safe(order.tracking) + '" aria-label="复制物流单号" title="复制物流单号">' + icon('copy') + '</button>' : '') + '</div>' : '') +
    (order.progress ? '<div class="logistics-progress"><i></i><div>' + safe(order.progress) +
      (order.progressAt ? '<time>' + safe(fullDate.format(new Date(order.progressAt))) + '</time>' : '') + '</div></div>' : '') +
    '</section>';
}

function detailsContent(record) {
  return '<div class="detail-content"><section class="customer-section"><h3>客户信息</h3>' +
    '<div class="detail-profile">' + avatar(record) + '<div><strong>' + safe(record.name) +
    '</strong>' + channelTag(record.platform) + '</div></div><dl><div><dt>客户编号</dt><dd>' +
    safe(record.customerId) + '</dd></div><div><dt>所属店铺</dt><dd>' + safe(record.shop) + '</dd></div></dl></section>' +
    '<section class="orders-section"><h3>关联订单</h3>' +
    (record.order ? orderCard(record.order) + logistics(record.order) : '<p class="no-order">当前会话暂无关联订单</p>') + '</section></div>';
}

function updateSendControls() {
  const record = state.record;
  const manual = record && getChannel(record.platform)?.outbound === 'manual';
  const pending = record && pendingSends.get(record.id)?.busy;
  $('send').innerHTML = pending ? '发送中…' : manual ? '复制回复 ' + icon('copy') : '发送 ' + icon('send');
  $('send').disabled = !record || !$('reply').value.trim() || Boolean(pending);
  $('reply').readOnly = Boolean(pending);
  $('quick').disabled = Boolean(pending);
}

function renderRecord({ redrawMessages = true } = {}) {
  const record = state.record;
  $('chat-content').hidden = !record;
  $('chat-empty').hidden = Boolean(record);
  $('chat-empty').innerHTML = '<span class="empty-icon">' + icon('chat') + '</span><h2>' +
    (state.loading ? '正在加载会话' : '选择一个会话') + '</h2>';
  $('details').innerHTML = '<div class="detail-heading"><h2>客户与订单</h2>' + icon('user') + '</div>' +
    (record ? detailsContent(record) : '<div class="small-empty"><p>选择会话后查看详情</p></div>');
  if (!record) return;
  $('chat-header').innerHTML = '<button type="button" class="icon-button back-button" data-action="back" aria-label="返回会话列表">' +
    icon('left') + '</button><div class="chat-identity">' + avatar(record) +
    '<div><h2>' + safe(record.name) + '</h2><div class="chat-subtitle">' + channelTag(record.platform) +
    '<span class="subtle-dot"></span><span>' + safe(record.shop) + '</span></div></div></div>' +
    '<div class="chat-head-actions"><span class="conversation-status ' + safe(record.status) + '"><i></i>' +
    safe(statuses[record.status]) + '</span><button class="button button-outline resolve-button" data-action="status">' +
    icon(record.status === 'resolved' ? 'refresh' : 'check') +
    '<span>' + (record.status === 'resolved' ? '重新打开' : '标为已解决') + '</span></button>' +
    '<button class="icon-button show-details" data-action="details" aria-label="客户与订单">' + icon('user') +
    '</button></div>';
  $('reply').value = drafts.get(record.id) ?? '';
  if (redrawMessages) renderMessages();
  renderSuggestion();
  updateSendControls();
}

function secondaryPage() {
  const target = $('secondary');
  if (state.page === 'orders') {
    const orders = new Map();
    for (const record of state.workspace?.conversations ?? []) {
      if (record.order) orders.set(JSON.stringify([record.platform, record.shopId, record.order.id]), record);
    }
    target.innerHTML = '<div class="secondary-head"><h2>会话关联订单</h2><span>' + orders.size +
      ' 笔订单</span></div>' +
      (orders.size ? '<div class="table-scroll"><table><thead><tr><th>订单编号</th><th>商品</th><th>渠道与店铺</th>' +
        '<th>客户</th><th>状态</th><th>实付</th><th>操作</th></tr></thead><tbody>' + Array.from(orders.values(), record =>
        '<tr><td><strong>' + safe(record.order.id) + '</strong></td><td>' + safe(record.order.product) +
        '</td><td>' + channelTag(record.platform) + '<small>' + safe(record.shop) + '</small></td><td>' +
        safe(record.name) + '</td><td><span class="order-status">' + safe(record.order.status) + '</span></td><td>' +
        safe(money(record.order.amount)) + '</td><td><button class="button button-outline" data-order-thread="' +
        safe(record.id) + '">详情</button></td></tr>').join('') + '</tbody></table></div>' :
        '<div class="small-empty">' + icon('box') + '<p>暂无关联订单</p></div>');
  } else if (state.page === 'settings') {
    const labels = { demo: '演示模式', configured: '已配置', pending: '待配置', manual: '手动发送' };
    target.innerHTML = '<div class="secondary-head"><h2>服务接入状态</h2><span>服务端配置</span></div>' +
      '<div class="connection-grid">' + (state.workspace?.channels ?? []).map(channel =>
        '<article class="connection"><div class="connection-title">' + channelTag(channel.id) + '</div><dl>' +
        '<div><dt>消息接收</dt><dd>' + safe(labels[channel.inbound]) + '</dd></div><div><dt>消息发送</dt><dd>' +
        safe(labels[channel.outbound]) + '</dd></div><div><dt>订单同步</dt><dd>' + safe(labels[channel.order]) +
        '</dd></div></dl></article>').join('') +
      '<article class="connection"><div class="connection-title dify-title">' + icon('spark') + ' Dify 工作流</div>' +
      '<dl><div><dt>建议回复</dt><dd>' + safe(labels[state.workspace?.dify] ?? '待配置') +
      '</dd></div></dl></article></div>' +
      '<p class="connection-note">在服务端配置各渠道网关与回调，以及 Dify 工作流地址和密钥。</p>';
  }
}

function showPage(page) {
  state.page = page;
  const labels = { inbox: ['会话', '客服工作台'], orders: ['订单', '订单查询'], settings: ['接入', '渠道接入'] };
  $('page-title').textContent = labels[page][1];
  $('eyebrow').innerHTML = '客服中心 ' + icon('chevron') + ' ' + labels[page][0];
  document.querySelectorAll('.rail-button').forEach(button => {
    const current = button.dataset.page === page;
    button.classList.toggle('is-current', current);
    if (current) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  $('workbench').hidden = $('metrics').hidden = page !== 'inbox';
  $('secondary').hidden = page === 'inbox';
  secondaryPage();
}

function applyRecord(record) {
  const previous = state.record;
  if (previous?.id === record.id && previous.messages.at(-1)?.id !== record.messages.at(-1)?.id) {
    suggestions.delete(record.id);
  }
  state.record = record;
  renderRecord({ redrawMessages: JSON.stringify(previous?.messages) !== JSON.stringify(record.messages) });
}

async function select(id, { read = false, openOnMobile = true } = {}) {
  const sequence = ++state.sequence;
  if (state.record?.id !== id) {
    closeQuick();
    state.record = null;
  }
  state.selected = id;
  state.loading = true;
  if (openOnMobile) $('workbench').dataset.mobileView = 'chat';
  renderList();
  if (!state.record) renderRecord();
  try {
    const { record, suggestion } = await api(threadUrl(id));
    if (sequence !== state.sequence) return;
    if (suggestion && !suggestions.has(id)) suggestions.set(id, suggestion);
    applyRecord(record);
    if (read && record.unread && record.messages.length) {
      const updated = await api(threadUrl(id, '/read'), 'POST', { latestId: record.messages.at(-1).id });
      if (sequence === state.sequence) applyRecord(updated);
      await refreshOverview();
    }
  } catch (error) {
    if (sequence === state.sequence) toast(error.message, true);
  } finally {
    if (sequence === state.sequence) {
      state.loading = false;
      if (!state.record) renderRecord();
    }
  }
}

async function refreshOverview() {
  const sequence = ++state.overviewSequence;
  const workspace = await api('/api/workspace');
  if (sequence !== state.overviewSequence) return;
  state.workspace = workspace;
  $('environment').lastElementChild.textContent = workspace.mode === 'demo' ? '本地演示' : '正式环境';
  $('environment').classList.toggle('is-live', workspace.mode === 'live');
  metrics();
  renderList();
  secondaryPage();
}

async function refreshWorkspace(initial = false) {
  await refreshOverview();
  const first = state.selected || state.workspace?.conversations[0]?.id;
  if (first && (initial || state.page === 'inbox')) {
    await select(first, { openOnMobile: false });
  } else if (!first) {
    renderRecord();
  }
}

function closeQuick() {
  $('quick-menu').hidden = true;
  $('quick').setAttribute('aria-expanded', 'false');
}

function setDraft(value, focus = false) {
  if (!state.record) return;
  drafts.set(state.record.id, value);
  $('reply').value = value;
  updateSendControls();
  if (focus) $('reply').focus();
}

async function suggest() {
  const record = state.record;
  const id = record.id;
  const latestId = record.messages.at(-1)?.id;
  state.generating.add(id);
  renderSuggestion();
  try {
    const result = await api(threadUrl(id, '/suggestion'), 'POST', {});
    if (state.record?.id === id && state.record.messages.at(-1)?.id === latestId) {
      suggestions.set(id, result);
    }
  } catch (error) {
    toast(error.message, true);
  } finally {
    state.generating.delete(id);
    if (state.record?.id === id) renderSuggestion();
  }
}

async function copy(value) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const input = document.createElement('textarea');
    input.value = value;
    input.className = 'clipboard-fallback';
    ($('dialog').open ? $('dialog') : document.body).append(input);
    input.select();
    const copied = document.execCommand('copy');
    input.remove();
    if (!copied) throw new Error('复制失败，请手动选中文本复制。');
  }
  toast('已复制到剪贴板');
}

async function send(event) {
  event.preventDefault();
  const record = state.record;
  const text = $('reply').value.trim();
  if (!record || !text) return;
  const id = record.id;
  if (getChannel(record.platform)?.outbound === 'manual') {
    try { await copy(text); } catch (error) { toast(error.message, true); }
    return;
  }
  let request = pendingSends.get(id);
  if (request?.busy) return;
  if (!request || request.text !== text) request = { text, clientMessageId: crypto.randomUUID() };
  request.busy = true;
  pendingSends.set(id, request);
  updateSendControls();
  try {
    const result = await api(threadUrl(id, '/messages'), 'POST', { text, clientMessageId: request.clientMessageId });
    pendingSends.delete(id);
    drafts.delete(id);
    if (state.record?.id === id) applyRecord(result);
    toast('回复已发送');
    await refreshOverview();
  } catch (error) {
    toast(error.message, true);
  } finally {
    request.busy = false;
    if (state.record?.id === id) updateSendControls();
  }
}

function openDialog(title, content) {
  $('dialog-body').innerHTML = '<div class="dialog-heading"><h2>' + safe(title) +
    '</h2><button class="icon-button" data-action="close-dialog" aria-label="关闭">' + icon('close') +
    '</button></div><div class="dialog-content">' + content + '</div>';
  if (!$('dialog').open) $('dialog').showModal();
}

function showOrder(record) {
  if (!record?.order) return;
  openDialog('订单详情', orderCard(record.order, false) + logistics(record.order) +
    (getChannel(record.platform)?.order === 'configured' ?
      '<button class="button button-outline full-button" data-refresh-order="' + safe(record.id) + '">' +
      icon('refresh') + ' 同步平台订单</button>' : ''));
}

async function updateStatus() {
  const record = state.record;
  const target = record.status === 'resolved' ? 'active' : 'resolved';
  const updated = await api(threadUrl(record.id, '/status'), 'PATCH', { status: target });
  if (state.record?.id === record.id) applyRecord(updated);
  await refreshOverview();
  toast(target === 'resolved' ? '会话已标为解决' : '已重新打开会话');
}

document.addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (!button || !button.closest('#quick-menu, #quick')) closeQuick();
  if (!button) return;
  const data = button.dataset;
  try {
    if (data.page) showPage(data.page);
    if (data.status || data.metric && data.metric !== 'settings') {
      state.status = data.status || data.metric;
      $('workbench').dataset.mobileView = 'list';
      renderList();
    }
    if (data.metric === 'settings' || data.action === 'settings') showPage('settings');
    if (data.thread) await select(data.thread, { read: true });
    if (data.template) {
      if (!$('reply').readOnly) setDraft(data.template, true);
      closeQuick();
    }
    if (button.id === 'quick') {
      $('quick-menu').hidden = !$('quick-menu').hidden;
      $('quick').setAttribute('aria-expanded', String(!$('quick-menu').hidden));
    }
    if (button.id === 'refresh') {
      button.disabled = true;
      try {
        await refreshWorkspace();
        toast('数据已刷新');
      } finally { button.disabled = false; }
    }
    if (data.copy) await copy(data.copy);
    if (data.action === 'status') await updateStatus();
    if (data.action === 'suggest') await suggest();
    if (data.action === 'apply' && !($('reply').readOnly)) {
      const suggestion = suggestions.get(state.record.id)?.text;
      if (suggestion) setDraft(suggestion, true);
    }
    if (data.action === 'back') $('workbench').dataset.mobileView = 'list';
    if (data.action === 'details') openDialog('客户与订单', detailsContent(state.record));
    if (data.action === 'view-order') showOrder(state.record);
    if (data.action === 'close-dialog') $('dialog').close();
    if (data.orderThread) showOrder((await api(threadUrl(data.orderThread))).record);
    if (data.refreshOrder) {
      button.disabled = true;
      try {
        const record = await api(threadUrl(data.refreshOrder, '/order'), 'POST', {});
        if ($('dialog').open && button.isConnected) showOrder(record);
        if (state.record?.id === record.id) applyRecord(record);
        await refreshOverview();
        toast('订单已同步');
      } finally { button.disabled = false; }
    }
  } catch (error) {
    toast(error.message, true);
  }
});

$('composer').addEventListener('submit', send);
$('reply').addEventListener('input', event => {
  if (state.record) drafts.set(state.record.id, event.target.value);
  updateSendControls();
});
$('reply').addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    if (!$('send').disabled) $('composer').requestSubmit();
  }
});
document.addEventListener('keydown', event => { if (event.key === 'Escape') closeQuick(); });
$('search').addEventListener('input', event => { state.query = event.target.value; renderList(); });
$('channel').addEventListener('change', event => { state.channel = event.target.value; renderList(); });

metrics();
renderList();
renderRecord();
refreshWorkspace(true).catch(error => {
  $('environment').lastElementChild.textContent = '连接失败';
  toast(error.message, true);
});
setInterval(() => {
  const current = state.record && state.workspace?.conversations.find(item => item.id === state.record.id);
  if (state.workspace?.mode !== 'live' || document.hidden) return;
  refreshOverview().then(() => {
    const latest = current && state.workspace.conversations.find(item => item.id === current.id);
    if (state.page === 'inbox' && latest?.id === state.record?.id &&
        latest?.updatedAt !== state.record?.updatedAt) return select(latest.id, { openOnMobile: false });
  }).catch(() => { $('environment').lastElementChild.textContent = '连接中断'; });
}, 15_000);
