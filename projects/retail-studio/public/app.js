import { icon } from './icons.js';
import { esc, money, pic, empty, pageTitle, shell, footer, hero, home, listing, detail, flashSection, countdown, flashActive, livePage, showroomPage } from './views.js';
import { login, account, referral, orders, adminView } from './account.js';

const main = document.querySelector('#main');
const panel = document.querySelector('#panel');
const header = document.querySelector('#header');
const persisted = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem('qx-' + key)) ?? fallback; } catch { return fallback; }
};
function persist(key, value) {
  try { localStorage.setItem('qx-' + key, JSON.stringify(value)); } catch { /* Storage can be unavailable in private clients. */ }
}
const state = { shop: null, profile: null, slide: 0, signup: false, cart: persisted('cart', []),
  ref: persisted('ref', ''), store: persisted('store', ''), clockOffset: 0, draft: null, modal: '' };
const viewed = new Set();
const now = () => Date.now() + state.clockOffset;
const token = () => Array.from(crypto.getRandomValues(new Uint8Array(18)), v => v.toString(16).padStart(2, '0')).join('');

async function api(path, data) {
  const response = await fetch('/api/' + path, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}
async function refresh(withProfile = false) {
  if (withProfile) [state.shop, state.profile] = await Promise.all([api('shop'), api('profile')]);
  else state.shop = await api('shop');
  state.clockOffset = state.shop.now - Date.now();
}
function renderHeader() {
  header.innerHTML = shell(location.pathname, state.cart.reduce((sum, item) => sum + item.quantity, 0),
    state.profile, new URLSearchParams(location.search).get('q'));
}
function track(params) {
  const ref = params.get('ref')?.toUpperCase();
  if (ref && /^[A-F0-9]{12}$/.test(ref)) {
    state.ref = ref;
    persist('ref', ref);
  }
  const store = params.get('store');
  if (!state.shop.showrooms.some(item => item.id === store)) return;
  state.store = store;
  persist('store', store);
  if (!viewed.has(store)) {
    viewed.add(store);
    api('showroom/visit', { store }).catch(() => viewed.delete(store));
  }
}
let rendered = 0;
async function render() {
  const sequence = ++rendered;
  const { shop, profile, slide } = state;
  const path = location.pathname;
  const params = new URLSearchParams(location.search);
  track(params);
  renderHeader();
  const auth = () => login(state.signup || (!state.authPicked && Boolean(state.ref)), state.ref);
  let html;
  if (path === '/') html = home(shop, now(), slide, profile);
  if (path === '/shop') html = listing(shop, params, profile);
  if (path === '/flash') html = pageTitle('限时秒杀', '活动限量，售完即止。') + flashSection(shop, now());
  if (path === '/live') html = livePage(shop, profile);
  if (path === '/showrooms') html = showroomPage(shop, params.get('store'), profile);
  if (path === '/member') html = profile ? account(profile) : pageTitle('会员中心') + auth();
  if (path === '/referral') html = profile ? referral(profile) : pageTitle('邀请有礼', '登录后获取专属推广链接，查看直接邀请与佣金明细。') + auth();
  if (path === '/orders') html = pageTitle('我的订单') + (profile ? orders(await api('orders'), { demoPayment: shop.demoPayment }) : auth());
  if (path.startsWith('/p/')) html = detail(shop.products.find(item => item.id === path.slice(3)), shop, now(), params, profile);
  if (path === '/admin') {
    try {
      const data = await api('admin/data');
      const requested = params.get('tab');
      const tab = ['orders', 'products', 'flash', 'live', 'showrooms', 'payouts'].includes(requested) ? requested : 'orders';
      html = adminView(data, tab);
    } catch (error) {
      if (error.status !== 401) throw error;
      html = login(false, '', true);
    }
  }
  if (sequence !== rendered) return;
  main.innerHTML = html ?? empty('页面不存在', '/', '回到首页');
  const player = main.querySelector('video');
  if (player) player.addEventListener('error', () => { player.nextElementSibling.hidden = false; });
}
function navigate(url, { replace = false, scroll = true } = {}) {
  if (panel.open) panel.close();
  history[replace ? 'replaceState' : 'pushState']({}, '', url);
  if (scroll) window.scrollTo(0, 0);
  return render().catch(error => {
    main.innerHTML = `<div class="empty"><p>${esc(error.message)}</p><a class="button subtle" href="/">回到首页</a></div>`;
  });
}
let toastTimer;
function notice(message) {
  const toast = document.querySelector('#toast');
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 3100);
}
function openPanel(title, html, mode) {
  state.modal = mode;
  panel.className = mode === 'qr' || mode === 'confirm' ? 'center-panel' : 'drawer';
  panel.setAttribute('aria-label', title);
  panel.innerHTML = `<div class="panel-head"><h2>${title}</h2><button data-action="close" aria-label="关闭">${icon('close')}</button></div><div class="panel-body">${html}</div>`;
  if (!panel.open) panel.showModal();
}
function saveCart() {
  persist('cart', state.cart);
  renderHeader();
}
function add(id, flash, channel, buy) {
  const p = state.shop.products.find(product => product.id === id);
  const limit = Math.min(p?.stock ?? 0, flash ? state.shop.flash?.deals.find(d => d.product === id)?.remaining ?? 0 : 20, 20);
  const existing = state.cart.find(item => item.id === id);
  const quantity = buy ? 1 : (existing?.quantity ?? 0) + 1;
  if (quantity > limit || (flash && !flashActive(state.shop, now()))) throw new Error('库存不足或秒杀优惠已结束');
  const item = { id, quantity, flash, channel };
  if (buy) return startCheckout([item], false);
  if (existing) Object.assign(existing, item);
  else state.cart.push(item);
  saveCart();
  notice('已加入购物袋');
}
function showCart() {
  const rows = state.cart.map(item => {
    const p = state.shop.products.find(product => product.id === item.id);
    const deal = item.flash && state.shop.flash?.deals.find(d => d.product === item.id);
    const amount = deal ? deal.price : state.profile ? p?.memberPrice : p?.price;
    const sku = `data-id="${esc(item.id)}"`;
    return `<div class="cart-row"><img src="${pic(p?.image)}" alt=""><div><b>${esc(p?.title ?? '商品已下架')}</b><p>${deal ? '秒杀价 · ' : ''}¥${money(amount)}</p>
      <div class="stepper"><button aria-label="减少" data-action="quantity" ${sku} data-change="-1">${icon('minus', 14)}</button><span>${item.quantity}</span><button aria-label="增加" data-action="quantity" ${sku} data-change="1">${icon('plus', 14)}</button></div></div><button class="text-button" data-action="remove" ${sku}>移除</button></div>`;
  });
  openPanel('购物袋', rows.length ? rows.join('') + '<button class="button primary full" data-action="checkout">去结算</button>' : empty('购物袋还是空的'), 'cart');
}
function changeCart(id, amount) {
  const item = state.cart.find(row => row.id === id);
  if (!item) return;
  if (amount > 0) {
    const p = state.shop.products.find(row => row.id === id);
    const deal = item.flash && state.shop.flash?.deals.find(d => d.product === id);
    if (item.quantity >= Math.min(20, p?.stock ?? 0, deal ? deal.remaining : 20)) throw new Error('已达到库存或限购数量');
  }
  item.quantity += amount;
  state.cart = state.cart.filter(row => row.quantity > 0);
  saveCart();
  showCart();
}
function startCheckout(items, fromCart) {
  state.draft = { items: items.map(item => ({ ...item })), fromCart, request: token(), lastSubmission: '', quote: null };
  showCheckout();
}
function showCheckout() {
  if (!state.profile) {
    const signup = state.signup || (!state.authPicked && Boolean(state.ref));
    openPanel('结算前请登录', login(signup, state.ref), 'checkout-auth');
    return;
  }
  const stores = state.shop.showrooms.map(store => `<option value="${store.id}" ${store.id === state.store ? 'selected' : ''}>${esc(store.name)}</option>`).join('');
  openPanel('确认订单', `<form data-form="order" class="checkout-form"><div id="quote-items"></div>
    <label>配送方式<select name="delivery"><option value="ship">快递配送</option><option value="pickup">展厅自提</option></select></label>
    <label data-delivery="ship">收货地址<input name="address" autocomplete="street-address" maxlength="200" required></label>
    <label data-delivery="pickup" hidden>自提展厅<select name="pickupStore">${stores}</select></label>
    <div class="form-grid"><label>联系人<input name="contact" autocomplete="name" required maxlength="40"></label><label>联系电话<input type="tel" name="phone" autocomplete="tel" required maxlength="20"></label></div>
    <label>使用积分<input name="pointsUsed" type="number" step="1" min="0" value="0"><small id="point-max"></small></label>
    <div id="quote-total" class="quote-total">正在核算订单…</div><p class="form-error" role="alert"></p>
    <button class="button primary full" type="submit" disabled>提交订单</button></form>`, 'checkout');
  updateQuote(panel.querySelector('form'));
}
function orderInput(form) {
  const fields = Object.fromEntries(new FormData(form));
  const pickup = fields.delivery === 'pickup';
  const channels = state.draft.items.map(item => item.channel);
  const channel = ['showroom', 'live', 'flash'].find(c => channels.includes(c)) ?? (state.store ? 'showroom' : 'storefront');
  return { items: state.draft.items, delivery: fields.delivery, showroom: pickup ? fields.pickupStore : state.store,
    channel, pointsUsed: Number(fields.pointsUsed || 0), contact: fields.contact, phone: fields.phone, address: pickup ? '' : fields.address };
}
let quoteVersion = 0;
async function updateQuote(form) {
  const version = ++quoteVersion;
  const submit = form.querySelector('button[type=submit]');
  const error = form.querySelector('.form-error');
  const data = orderInput(form);
  const shipping = data.delivery === 'ship';
  form.querySelector('[data-delivery=ship]').hidden = !shipping;
  form.querySelector('[data-delivery=pickup]').hidden = shipping;
  form.elements.address.required = shipping;
  submit.disabled = true;
  error.textContent = '';
  try {
    const quote = await api('quote', data);
    if (version !== quoteVersion || !form.isConnected) return;
    state.draft.quote = quote;
    form.querySelector('#quote-items').innerHTML = quote.items.map(item => `<div class="checkout-line"><span>${esc(item.title)} × ${item.quantity}</span><b>¥${money(item.price * item.quantity)}</b></div>`).join('');
    form.querySelector('#point-max').textContent = '本单最多抵扣 ' + quote.maxPoints + ' 积分';
    form.elements.pointsUsed.max = quote.maxPoints;
    form.querySelector('#quote-total').innerHTML = `<span>运费 ¥${money(quote.shipping)} · 积分抵扣 ¥${money(data.pointsUsed)}</span><strong>合计 ¥${money(quote.total)}</strong>`;
    submit.disabled = false;
  } catch (exception) {
    if (version === quoteVersion && form.isConnected) error.textContent = exception.message;
  }
}
function showQr(id) {
  const store = state.shop.showrooms.find(item => item.id === id);
  const url = location.origin + '/s/' + id;
  openPanel(esc(store.name), `<div class="qr"><img src="/api/showroom/qr?store=${id}" alt="扫描进入展厅"><p>扫码查看展厅同款好物</p><a download="qixuan-${id}.svg" class="button primary" href="/api/showroom/qr?store=${id}">下载展厅码</a><button class="button subtle" data-action="copy" data-value="${esc(url)}">复制链接</button></div>`, 'qr');
}
function askOrder(button) {
  const { id, admin, orderAction } = button.dataset;
  const labels = { pay: '模拟支付', cancel: '取消订单', ship: '发货', pickup: '备货完成', collected: '核销自提', receive: '确认收货', refund: '确认退款' };
  openPanel(labels[orderAction], `<form data-form="order-action"><p>订单 ${esc(id)}</p><input type="hidden" name="id" value="${esc(id)}"><input type="hidden" name="admin" value="${admin === 'yes' ? 'yes' : ''}"><input type="hidden" name="action" value="${orderAction}">
  ${orderAction === 'ship' ? '<label>运单号<input name="tracking" maxlength="60" required></label>' : ''}
  <button class="button primary full">确认${['receive', 'refund'].includes(orderAction) ? '' : labels[orderAction]}</button><p class="form-error" role="alert"></p></form>`, 'confirm');
}
async function copy(value) {
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(value); notice('链接已复制'); return; } catch { /* Display a selectable link. */ }
  }
  openPanel('分享链接', `<label>长按或选中复制链接<input readonly value="${esc(value)}"></label>`, 'confirm');
  panel.querySelector('input').select();
}
async function encodePicture(file) {
  if (!file.size) return undefined;
  if (file.size > 10000000) throw new Error('请选择 10 MB 以内的商品图片');
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 760 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of [.84, .65, .48]) {
      const encoded = canvas.toDataURL('image/webp', quality);
      if (encoded.startsWith('data:image/webp;base64,') && encoded.length <= 246600) return encoded.split(',')[1];
    }
    throw new Error('图片无法压缩，请选择尺寸更小的商品图片');
  } finally {
    bitmap.close();
  }
}

document.addEventListener('click', async event => {
  const link = event.target.closest('a[href]');
  if (link && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey &&
      link.origin === location.origin && !link.hasAttribute('download') && !link.getAttribute('href').startsWith('#')) {
    event.preventDefault();
    await navigate(link.pathname + link.search + link.hash);
    return;
  }
  const button = event.target.closest('[data-action]');
  if (!button || !state.shop) return;
  const { action, id, channel, flash, index, change, value } = button.dataset;
  try {
    if (action === 'slide') {
      state.slide = Number(index);
      main.querySelector('.hero').outerHTML = hero(state.slide);
      main.querySelector('.hero-dots .active').focus({ preventScroll: true });
    }
    if (action === 'cart') showCart();
    if (action === 'close') panel.close();
    if (action === 'add' || action === 'buy') add(id, flash === 'yes', channel, action === 'buy');
    if (action === 'quantity' || action === 'remove') changeCart(id, action === 'remove' ? -21 : Number(change));
    if (action === 'checkout') startCheckout(state.cart, true);
    if (action === 'qr') showQr(id);
    if (action === 'copy') await copy(value);
    if (action === 'auth-mode') {
      state.signup = !(state.signup || (!state.authPicked && Boolean(state.ref)));
      state.authPicked = true;
      if (state.modal === 'checkout-auth' && panel.open) showCheckout();
      else await render();
    }
    if (action === 'logout' || action === 'admin-logout') {
      await api(action === 'logout' ? 'logout' : 'admin/logout', {});
      await refresh(true);
      await render();
    }
    if (action === 'order-action') askOrder(button);
  } catch (error) {
    notice(error.message);
  }
});

document.addEventListener('change', event => {
  const control = event.target;
  if (control.dataset.control === 'sort') {
    const params = new URLSearchParams(location.search);
    params.set('sort', control.value);
    navigate('/shop?' + params, { scroll: false });
  }
  if (control.form?.dataset.form === 'order' && ['delivery', 'pickupStore', 'pointsUsed'].includes(control.name)) updateQuote(control.form);
});
document.addEventListener('submit', async event => {
  const form = event.target;
  const type = form.dataset.form;
  if (!type) return;
  event.preventDefault();
  const formData = new FormData(form);
  const fields = Object.fromEntries(formData);
  if (type === 'search') return navigate('/shop?q=' + encodeURIComponent(fields.q.trim()));
  const errorBox = form.querySelector('.form-error');
  const submit = event.submitter ?? form.querySelector('button:not([type=button])');
  if (submit?.disabled || form.dataset.busy) return;
  form.dataset.busy = 'true';
  if (submit) submit.disabled = true;
  if (errorBox) errorBox.textContent = '';
  try {
    if (type === 'login' || type === 'signup') {
      await api(type, fields);
      if (type === 'signup') { state.ref = ''; persist('ref', ''); }
      await refresh(true);
      await render();
      if (panel.open && state.modal === 'checkout-auth') showCheckout();
      notice(type === 'signup' ? '注册成功' : '登录成功');
    }
    if (type === 'order') {
      const data = orderInput(form);
      const fingerprint = JSON.stringify(data);
      if (state.draft.lastSubmission && fingerprint !== state.draft.lastSubmission) state.draft.request = token();
      state.draft.lastSubmission = fingerprint;
      await api('orders', { ...data, request: state.draft.request, expectedTotal: state.draft.quote?.total });
      if (state.draft.fromCart) {
        const placed = new Set(state.draft.items.map(item => item.id));
        state.cart = state.cart.filter(item => !placed.has(item.id));
        saveCart();
      }
      await refresh(true);
      await navigate('/orders');
      notice('订单已提交');
    }
    if (type === 'order-action') {
      await api((fields.admin ? 'admin/' : '') + 'orders/' + fields.id + '/' + fields.action, { tracking: fields.tracking });
      panel.close();
      await refresh(true);
      await render();
      notice('订单已更新');
    }
    if (type === 'admin-login') { await api('admin/login', fields); await render(); }
    if (type === 'payout') {
      await api('payouts', { amount: Math.round(Number(fields.amount) * 100) });
      await refresh(true);
      await render();
      notice('结算申请已提交');
    }
    if (type === 'admin-product') {
      for (const key of ['listPrice', 'price', 'memberPrice', 'floor']) fields[key] = Math.round(Number(fields[key]) * 100);
      fields.imageData = await encodePicture(fields.picture);
      delete fields.picture;
      await api('admin/product', { ...fields, stock: Number(fields.stock), active: Boolean(fields.active) });
    }
    if (type === 'admin-flash') {
      const deals = formData.getAll('selected').map(product => ({ product, price: Math.round(Number(fields['price-' + product]) * 100), limit: Number(fields['limit-' + product]) }));
      await api('admin/flash', { start: Date.parse(fields.start + ':00+08:00'), end: Date.parse(fields.end + ':00+08:00'), deals });
    }
    if (type === 'admin-live') await api('admin/live', { ...fields, products: formData.getAll('products') });
    if (type === 'admin-showroom') await api('admin/showroom', { ...fields, products: formData.getAll('products') });
    if (type === 'admin-payout') await api('admin/payout', fields);
    if (['admin-product', 'admin-flash', 'admin-live', 'admin-showroom', 'admin-payout'].includes(type)) {
      await refresh();
      await render();
      notice('已保存');
    }
  } catch (error) {
    if (type === 'order' && error.status === 409 && /价格|优惠已变化/.test(error.message)) await updateQuote(form);
    if (errorBox) errorBox.textContent = error.message;
    else notice(error.message);
  } finally {
    delete form.dataset.busy;
    if (submit?.isConnected && type !== 'order') submit.disabled = false;
    if (submit?.isConnected && type === 'order' && state.draft?.quote) submit.disabled = false;
  }
});
panel.addEventListener('click', event => { if (event.target === panel) panel.close(); });
window.addEventListener('popstate', () => { if (panel.open) panel.close(); render().catch(error => notice(error.message)); });
document.querySelector('#footer').innerHTML = footer();

try {
  await refresh(true);
  await render();
  let wasActive = flashActive(state.shop, now());
  setInterval(() => {
    const timer = main.querySelector('.countdown');
    const active = flashActive(state.shop, now());
    if (timer && active !== wasActive) render().catch(error => notice(error.message));
    else if (timer) timer.innerHTML = countdown(state.shop, now());
    wasActive = active;
  }, 1000);
} catch (error) {
  const fallback = document.createElement('p');
  fallback.className = 'loading';
  fallback.textContent = error.message + '，请刷新重试。';
  main.replaceChildren(fallback);
}
