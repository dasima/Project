
const $ = selector => document.querySelector(selector);
const iconPaths = {
  link: '<path d="m10 13 4-4M8.5 16.5l-1 1a3.6 3.6 0 0 1-5-5l4.2-4.2a3.6 3.6 0 0 1 5 0m.6 7.4a3.6 3.6 0 0 0 5 0l4.2-4.2a3.6 3.6 0 0 0-5-5l-1 1" transform="translate(.4 -1)"/>',
  sparkle: '<path d="M11 2.5 12.8 8l5.7 2-5.7 1.9L11 18l-2-6.1L3.5 10 9 8l2-5.5zm7 12 .9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9.9-2.6z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="10.5" cy="10.5" r="5.8"/><path d="m15 15 4.5 4.5"/>',
  pin: '<path d="M19 10c0 4.5-7 9.5-7 9.5S5 14.5 5 10a7 7 0 1 1 14 0Z"/><circle cx="12" cy="10" r="2.1"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  'arrow-right': '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  clipboard: '<rect x="6" y="5" width="12" height="16" rx="2"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="M9 11h6m-6 4h6"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5m-18 4 9 5 9-5"/>',
  grid: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>',
  office: '<path d="M7 4h10v10H7zM5 12v4h14v-4m-7 4v4m-4 0h8"/>',
  box: '<path d="m12 3 9 5v9l-9 5-9-5V8l9-5Zm-9 5 9 5 9-5m-9 5v9M7.5 5.5l9 5"/>',
  monitor: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 17v4m-4 0h8"/>',
  tool: '<path d="M14.5 6.5a4 4 0 0 0-5 5L4 17a2 2 0 0 0 3 3l5.5-5.5a4 4 0 0 0 5-5l-2.5 2.5-3-3 2.5-2.5Z"/>',
  home: '<path d="m3 10 9-7 9 7m-16-1v11h14V9m-10 11v-6h6v6"/>',
  dots: '<path d="M5 12h.01m6.99 0h.01m6.99 0h.01" stroke-width="3.5"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
};

const categoryIcons = ['office', 'box', 'monitor', 'tool', 'home', 'dots'];
const exampleDemands = [
  ['办公椅采购', '想买 20 把透气网布办公椅，单价不超过 400 元。'],
  ['定制包装', '需要广东供应的 200 个可定制瓦楞纸箱，单价 5 元以内。'],
  ['企业电脑', '给团队采购 10 台 16GB 轻薄笔记本电脑，总预算 3 万元。'],
];

const state = {
  market: [],
  categories: [],
  regions: [],
  units: [],
  workspace: { products: [], demands: [] },
  match: { matches: [] },
  view: 'market',
  tab: 'products',
  category: '',
  query: '',
  region: '',
  sort: 'new',
};

const currency = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const calendar = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeZone: 'Asia/Shanghai' });
const dialog = $('#dialog');
let toastTimer;
let marketLoaded = false;
let matchPending = false;
let workspaceRequest;

function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, symbol => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[symbol]);
}

function icon(name, className = '') {
  return `<span class="${className}" data-icon="${name}" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${iconPaths[name] || ''}</svg></span>`;
}

function notify(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}

async function api(path, method = 'GET', body) {
  const response = await fetch(path, {
    method,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '请求失败，请重试。');
  return data;
}

function optionList(values, selected, prompt = '') {
  return (prompt ? `<option value="">${escape(prompt)}</option>` : '')
    + values.map(value => `<option${selected === value ? ' selected' : ''}>${escape(value)}</option>`).join('');
}

async function refreshMarket() {
  const payload = await api('/api/market');
  state.market = payload.products;
  state.categories = payload.categories;
  state.regions = payload.regions;
  state.units = payload.units;
  marketLoaded = true;
  $('#region').innerHTML = optionList(state.regions, state.region, '全部地区');
  showCategories();
  renderMarket();
}

function showCategories() {
  $('#categories').innerHTML = ['', ...state.categories].map((category, index) => {
    const active = category === state.category;
    return `<button class="category${active ? ' active' : ''}" type="button" data-category="${escape(category)}" aria-pressed="${active}">${icon(categoryIcons[index - 1] ?? 'grid')}${escape(category || '全部产品')}</button>`;
  }).join('');
}

function price(product) {
  return `<span class="price"><span class="currency">¥</span>${currency.format(product.price)}<small>/ ${escape(product.unit)}</small></span>`;
}

function productMedia(product, showCategory = false, eager = false) {
  return `<span class="product-media">${icon('box', 'media-placeholder')}
    ${product.image ? `<img src="${escape(product.image)}" alt="" loading="${eager ? 'eager' : 'lazy'}">` : ''}
    ${showCategory ? `<span class="product-category">${escape(product.category)}</span>` : ''}</span>`;
}

function productCard(product, index) {
  return `<button type="button" class="product-card" data-product="${escape(product.id)}" aria-label="查看${escape(product.name)}">
    ${productMedia(product, true, index < 3)}
    <span class="product-body"><span class="product-title">${escape(product.name)}</span>
      <span class="product-supplier">${escape(product.supplier)}</span>
      <span class="product-meta">${price(product)}<span class="product-location">${icon('pin')}${escape(product.city)}</span></span>
      <span class="product-foot"><span>${product.minOrder}${escape(product.unit)}起订</span><span class="product-link">查看详情 ${icon('arrow-right')}</span></span>
    </span>
  </button>`;
}

function empty(title, description, action = '', label = '', glyph = 'box') {
  return `<div class="empty">${icon(glyph)}<h3>${title}</h3><p>${description}</p>${action ? `<button class="button outline" type="button" data-action="${action}">${label}</button>` : ''}</div>`;
}

function normalize(value) {
  return value.normalize('NFKC').trim().toLowerCase();
}

function renderMarket() {
  const terms = normalize(state.query).split(/\s+/).filter(Boolean);
  const results = state.market.filter(product => {
    if (state.category && product.category !== state.category) return false;
    if (state.region && product.region !== state.region) return false;
    const searchable = normalize([product.name, product.supplier, product.category, product.region, product.city, product.description, ...product.tags].join(' '));
    return terms.every(term => searchable.includes(term));
  });
  if (state.sort === 'price-asc') results.sort((a, b) => a.price - b.price);
  if (state.sort === 'price-desc') results.sort((a, b) => b.price - a.price);
  $('#result-count').innerHTML = `共 <strong>${results.length}</strong> 件产品`;
  $('#product-grid').innerHTML = results.length
    ? results.map(productCard).join('')
    : empty('没有找到符合条件的产品', '试试其他关键词，或放宽筛选条件。', 'reset-filters', '清空筛选', 'search');
}

async function refreshWorkspace(force = false) {
  if (workspaceRequest && !force) return workspaceRequest;
  const request = api('/api/workspace').then(payload => {
    if (request !== workspaceRequest) return;
    state.workspace = payload;
    renderWorkspace();
  }).catch(error => {
    if (request !== workspaceRequest) return;
    $('#workspace-list').innerHTML = empty('工作台加载失败', escape(error.message), 'reload-workspace', '重新加载');
  }).finally(() => {
    if (request === workspaceRequest) workspaceRequest = null;
  });
  workspaceRequest = request;
  return request;
}

function renderWorkspace() {
  const isProducts = state.tab === 'products';
  const create = $('#workspace-create');
  create.dataset.action = isProducts ? 'new-product' : 'new-demand';
  create.innerHTML = `${icon('plus')}${isProducts ? '发布产品' : '发布需求'}`;
  for (const tab of document.querySelectorAll('[data-tab]')) {
    const active = tab.dataset.tab === state.tab;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-pressed', active);
  }
  const items = state.workspace[state.tab];
  if (!items.length) {
    $('#workspace-list').innerHTML = isProducts
      ? empty('还没有发布产品', '发布后，采购方可在产品市场搜索到你的产品。', 'new-product', '发布产品')
      : empty('还没有提交采购需求', '填写采购计划，工作台会保存每一条采购需求。', 'new-demand', '发布采购需求', 'clipboard');
    return;
  }
  $('#workspace-list').innerHTML = items.map(item => isProducts
    ? `<article class="workspace-item"><div><h3>${escape(item.name)}<span class="status-chip${item.active ? '' : ' inactive'}">${item.active ? '已上架' : '已下架'}</span></h3><p>${escape(item.category)} · ¥${currency.format(item.price)} / ${escape(item.unit)} · 更新于 ${calendar.format(new Date(item.updatedAt))}</p></div>
    <div class="item-actions"><button class="button outline" type="button" data-edit="${escape(item.id)}">编辑</button><button class="button outline" type="button" data-toggle="${escape(item.id)}">${item.active ? '下架' : '重新上架'}</button></div></article>`
    : `<article class="workspace-item"><div><h3>${escape(item.title)}</h3><p>${escape(item.description)}</p><p>${calendar.format(new Date(item.createdAt))}</p></div><div class="item-actions"><button class="button outline" type="button" data-rematch="${escape(item.id)}">匹配产品</button></div></article>`
  ).join('');
}

function route() {
  const name = location.hash.slice(1);
  const next = name === 'match' || name === 'workspace' ? name : 'market';
  const changed = state.view !== next;
  state.view = next;
  for (const view of ['market', 'match', 'workspace']) {
    $(`#${view}-view`).hidden = view !== next;
    const nav = $(`[data-nav="${view}"]`);
    if (view === next) nav.setAttribute('aria-current', 'page');
    else nav.removeAttribute('aria-current');
  }
  if (next === 'workspace') void refreshWorkspace();
  if (changed) {
    window.scrollTo(0, 0);
    document.querySelector(`#${next}-view h1`)?.focus({ preventScroll: true });
  }
}

function navigate(view) {
  if (location.hash !== `#${view}`) location.hash = view;
  route();
}

function showDialog(title, body) {
  dialog.innerHTML = `<div class="dialog-head"><h2 id="dialog-title">${escape(title)}</h2><button class="icon-button" type="button" data-action="close-dialog" aria-label="关闭">${icon('close')}</button></div>${body}`;
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  dialog.querySelector('form input, .icon-button')?.focus();
}

function detail(product) {
  showDialog(product.name, `<div class="detail">
    ${productMedia(product, true, true)}
    <div class="detail-facts">${price(product)}<span>${product.minOrder}${escape(product.unit)}起订</span><span>${icon('pin')} ${escape(product.region === product.city ? product.city : `${product.region} · ${product.city}`)}</span></div>
    <p>供应商　${escape(product.supplier)}</p><p class="detail-description">${escape(product.description)}</p>
    ${product.tags.length ? `<div class="detail-tags">${product.tags.map(tag => `<span>${escape(tag)}</span>`).join('')}</div>` : ''}
    <div class="dialog-actions"><button class="button outline" type="button" data-action="close-dialog">关闭</button><button class="button primary" type="button" data-demand-product="${escape(product.id)}">提交相关需求 ${icon('arrow-right')}</button></div>
  </div>`);
}

function input(label, markup) {
  return `<label><span class="field-label">${label}</span>${markup}</label>`;
}

function formFooter(label) {
  return `<p class="form-error" role="alert" hidden></p><div class="dialog-actions"><button class="button outline" data-action="close-dialog" type="button">取消</button><button class="button primary" type="submit">${label}</button></div>`;
}

async function productForm(product) {
  if (!marketLoaded) {
    try { await refreshMarket(); }
    catch (error) { notify(error.message); return; }
  }
  const item = product || {};
  showDialog(product ? '编辑产品' : '发布产品', `<form class="dialog-form" id="product-form" data-id="${escape(item.id)}">
    ${input('产品名称', `<input name="name" required maxlength="70" value="${escape(item.name)}" placeholder="例如，人体工学网布办公椅">`)}
    <div class="form-row">
      ${input('品类', `<select name="category" required>${optionList(state.categories, item.category, '选择产品品类')}</select>`)}
      ${input('供应商', `<input name="supplier" required maxlength="60" value="${escape(item.supplier)}" placeholder="企业或供应商名称">`)}
    </div>
    <div class="form-row">
      ${input('供货地区', `<select name="region" required>${optionList(state.regions, item.region, '选择省份或直辖市')}</select>`)}
      ${input('城市', `<input name="city" required maxlength="24" value="${escape(item.city)}" placeholder="例如，杭州">`)}
    </div>
    <div class="form-row three">
      ${input('单价（元）', `<input name="price" type="number" required step="0.01" min="0.01" max="100000000" value="${escape(item.price)}">`)}
      ${input('计价单位', `<select name="unit" required>${optionList(state.units, item.unit ?? '件')}</select>`)}
      ${input('起订量', `<input name="minOrder" type="number" required step="1" min="1" max="100000000" value="${escape(item.minOrder ?? 1)}">`)}
    </div>
    ${input('产品描述', `<textarea name="description" required maxlength="1000" placeholder="填写规格、用途或可提供的服务">${escape(item.description)}</textarea>`)}
    ${input('标签（可选）', `<input name="tags" maxlength="85" value="${escape(item.tags?.join('，'))}" placeholder="用逗号分隔，最多 5 个">`)}
    ${input('产品图片（可选）', `<input name="image" type="file" accept="image/jpeg,image/png,image/webp"><small>${item.image ? '选择新图片可替换原图。' : '支持 2 MB 以内的 JPG、PNG 或 WebP。'}</small>`)}
    ${formFooter(product ? '保存修改' : '发布产品')}
  </form>`);
  $('#product-form input').focus();
}

function demandForm(description = '', title = '') {
  showDialog('发布采购需求', `<form class="dialog-form" id="demand-form">
    ${input('需求名称', `<input name="title" required maxlength="70" value="${escape(title)}" placeholder="例如，采购一批网布办公椅">`)}
    ${input('需求详情', `<textarea name="description" required minlength="2" maxlength="1200" placeholder="填写计划采购的产品、数量、预算和供货要求">${escape(description)}</textarea>`)}
    ${formFooter('提交需求')}
  </form>`);
  $('#demand-form input').focus();
}

function parseFile(file) {
  if (!file.size) return Promise.resolve(null);
  if (file.size > 2_000_000) return Promise.reject(new Error('请选择 2 MB 以内的图片。'));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('无法读取图片，请重新选择。'));
    reader.readAsDataURL(file);
  });
}

function showError(form, message) {
  const node = form.querySelector('.form-error');
  node.textContent = message;
  node.hidden = !message;
}

async function saveForm(form) {
  const button = form.querySelector('[type="submit"]');
  button.disabled = true;
  showError(form, '');
  const fields = Object.fromEntries(new FormData(form));
  try {
    if (form.id === 'product-form') {
      const id = form.dataset.id;
      fields.price = Number(fields.price);
      fields.minOrder = Number(fields.minOrder);
      fields.tags = fields.tags.split(/[,，、]/).map(tag => tag.trim()).filter(Boolean);
      fields.image = await parseFile(fields.image);
      await api(id ? `/api/products/${id}` : '/api/products', id ? 'PUT' : 'POST', fields);
      if (dialog.contains(form)) dialog.close();
      notify(id ? '产品已更新。' : '产品已发布，可在市场中查看。');
      state.tab = 'products';
      void refreshWorkspace(true);
      navigate('workspace');
      try { await refreshMarket(); } catch (error) { notify(error.message); }
    } else {
      await api('/api/demands', 'POST', fields);
      if (dialog.contains(form)) dialog.close();
      notify('采购需求已提交。');
      state.tab = 'demands';
      void refreshWorkspace(true);
      navigate('workspace');
    }
  } catch (error) {
    showError(form, error.message);
  } finally {
    button.disabled = false;
  }
}

function renderMatch(data) {
  const { mode, intent, matches } = data;
  const filters = [
    intent.category,
    ...intent.locations,
    ...intent.preferredLocations.map(location => `优先 ${location}`),
    intent.quantity !== null && `需求 ${intent.quantity}${intent.unit || '件'}`,
    intent.maxUnitPrice !== null && `单价 ≤ ¥${currency.format(intent.maxUnitPrice)}`,
    intent.maxTotal !== null && `总预算 ≤ ¥${currency.format(intent.maxTotal)}`,
  ].filter(Boolean);
  $('#match-results').innerHTML = `<h2>匹配结果</h2><p class="result-mode">${mode === 'model' ? '模型辅助匹配' : '本地匹配'} · 找到 ${matches.length} 个产品</p>
    ${filters.length ? `<div class="intent-tags">${filters.map(filter => `<span>${escape(filter)}</span>`).join('')}</div>` : ''}
    ${matches.length ? `<div class="match-list">${matches.map(({ product, reason }) => `<article class="match-item">
      ${productMedia(product)}<div><h3>${escape(product.name)}</h3><p>${escape(product.supplier)} · ¥${currency.format(product.price)} / ${escape(product.unit)}</p><p><strong>推荐理由</strong>　${escape(reason)}</p></div>
      <button type="button" class="button outline" data-product="${escape(product.id)}">查看产品 ${icon('arrow-right')}</button></article>`).join('')}</div>`
      : empty('暂未找到合适的产品', '补充产品名称，或调整预算、数量和供货地区后再试。', '', '', 'search')}`;
}

async function runMatch(description) {
  if (matchPending) return;
  const text = description.trim();
  const form = $('.full-match');
  $('#match-description').value = text;
  navigate('match');
  showError(form, '');
  if (text.length < 2) {
    showError(form, '请填写至少 2 个字符的采购需求。');
    $('#match-description').focus();
    return;
  }
  matchPending = true;
  const submits = [...document.querySelectorAll('[data-match-form] [type="submit"]')];
  submits.forEach(button => { button.disabled = true; });
  $('#match-results').innerHTML = '<p class="result-mode" role="status">正在分析需求并查找产品…</p>';
  try {
    state.match = await api('/api/matches', 'POST', { description: text });
    renderMatch(state.match);
  } catch (error) {
    $('#match-results').replaceChildren();
    showError(form, error.message);
  } finally {
    matchPending = false;
    submits.forEach(button => { button.disabled = false; });
  }
}

function findProduct(id) {
  return state.market.find(product => product.id === id)
    ?? state.match.matches.find(item => item.product.id === id)?.product;
}

async function toggleProduct(id, button) {
  const product = state.workspace.products.find(item => item.id === id);
  if (!product) return;
  button.disabled = true;
  try {
    await api(`/api/products/${id}`, 'PATCH', { active: !product.active });
    if (state.match.matches.some(item => item.product.id === id)) {
      state.match.matches = state.match.matches.filter(item => item.product.id !== id);
      renderMatch(state.match);
    }
    notify(product.active ? '产品已下架。' : '产品已重新上架。');
    await Promise.all([refreshWorkspace(true), refreshMarket()]);
  } catch (error) {
    notify(error.message);
  } finally {
    button.disabled = false;
  }
}

document.querySelectorAll('[data-icon]').forEach(node => {
  node.innerHTML = icon(node.dataset.icon);
  node.setAttribute('aria-hidden', 'true');
});
document.querySelectorAll('[data-examples]').forEach(node => {
  node.innerHTML = exampleDemands.map(([label], index) => `<button class="example" type="button" data-example="${index}">${label}</button>`).join('');
});
window.addEventListener('hashchange', route);
$('#market-search').addEventListener('submit', event => {
  event.preventDefault();
  state.query = $('#search').value;
  renderMarket();
});
$('#search').addEventListener('search', event => {
  if (!event.target.value) {
    state.query = '';
    renderMarket();
  }
});
$('#region').addEventListener('change', event => {
  state.region = event.target.value;
  renderMarket();
});
$('#sort').addEventListener('change', event => {
  state.sort = event.target.value;
  renderMarket();
});
document.addEventListener('submit', event => {
  const form = event.target;
  if (form.matches('[data-match-form]')) {
    event.preventDefault();
    if (form.elements.description.value.trim().length < 2) showError(form, '请填写至少 2 个字符的采购需求。');
    else void runMatch(form.elements.description.value);
  }
  if (form.matches('#product-form, #demand-form')) {
    event.preventDefault();
    void saveForm(form);
  }
});
document.addEventListener('error', event => {
  if (event.target.matches?.('.product-media img')) event.target.remove();
}, true);

document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  const { category, product, action, edit, toggle, example, tab, demandProduct, rematch } = button.dataset;
  if (category !== undefined) {
    state.category = category;
    for (const item of $('#categories').querySelectorAll('button')) {
      const active = item.dataset.category === category;
      item.classList.toggle('active', active);
      item.setAttribute('aria-pressed', active);
    }
    renderMarket();
  }
  if (product) {
    const item = findProduct(product);
    if (item) detail(item);
  }
  if (edit) void productForm(state.workspace.products.find(item => item.id === edit));
  if (toggle) void toggleProduct(toggle, button);
  if (example !== undefined) {
    const form = button.closest('form');
    form.elements.description.value = exampleDemands[Number(example)][1];
    form.elements.description.focus();
    showError(form, '');
  }
  if (tab) {
    state.tab = tab;
    renderWorkspace();
  }
  if (demandProduct) {
    const item = findProduct(demandProduct);
    if (item) demandForm(`想采购${item.name}。`, `采购${item.name}`.slice(0, 70));
  }
  if (rematch) {
    const demand = state.workspace.demands.find(item => item.id === rematch);
    if (demand) void runMatch(demand.description);
  }
  switch (action) {
    case 'browse': $('#catalog').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' }); break;
    case 'new-product': void productForm(); break;
    case 'new-demand': demandForm(button.closest('.full-match') ? $('#match-description').value : ''); break;
    case 'close-dialog': dialog.close(); break;
    case 'reload-workspace': void refreshWorkspace(); break;
    case 'reload-market': void loadMarket(); break;
    case 'reset-filters':
      state.category = state.query = state.region = '';
      $('#search').value = $('#region').value = '';
      showCategories();
      renderMarket();
      break;
  }
});

async function loadMarket() {
  try { await refreshMarket(); }
  catch (error) {
    $('#result-count').textContent = '产品加载失败';
    $('#product-grid').innerHTML = empty('暂时无法加载产品', escape(error.message), 'reload-market', '重新加载');
  }
}
route();
void loadMarket();
