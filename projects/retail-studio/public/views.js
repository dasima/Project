import { icon } from './icons.js';

export const esc = (value = '') => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export const money = cents => ((cents ?? 0) / 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
export const date = value => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short' }).format(value);
export const pic = name => '/media/' + encodeURIComponent(name ?? '');
export const empty = (message, href = '/shop', label = '去逛逛') => `<div class="empty">${icon('bag', 34)}<p>${esc(message)}</p><a class="button primary" href="${href}">${label}</a></div>`;
export const pageTitle = (title, sub = '') => `<div class="page-title"><h1>${title}</h1>${sub ? `<p>${sub}</p>` : ''}</div>`;
export const btn = (label, action, data = '', cls = 'subtle') => `<button type="button" class="button ${cls}" data-action="${action}" ${data}>${label}</button>`;
export const statusNames = { pending: '待支付', paid: '已支付', shipped: '待收货', ready: '待自提', completed: '已完成', cancelled: '已取消', refunded: '已退款' };
const entry = [
  ['/shop', 'grid', '全部商品', '精选好物一站购', 'mint'],
  ['/flash', 'bolt', '限时秒杀', '每日限量好价', 'coral'],
  ['/live', 'live', '直播好物', '直击好物现场', 'lilac'],
  ['/showrooms', 'pin', '线下展厅', '到店体验同款', 'blue'],
  ['/member', 'crown', '会员中心', '积分抵现有礼', 'gold'],
  ['/referral', 'gift', '邀请有礼', '分享好物赚奖励', 'pink'],
];
const navigation = [['/', '首页'], ['/shop', '全部商品'], ['/flash', '限时秒杀'], ['/live', '直播好物'], ['/showrooms', '线下展厅'], ['/member', '会员中心']];
const brand = `<a class="brand" href="/" aria-label="栖选首页"><img src="/mark.svg" alt=""><span><b>栖选商城</b><small>QIXUAN SELECT</small></span></a>`;
export function shell(path, cartCount, profile, query) {
  return `<div class="utility"><div class="wrap utility-inner"><span>${icon('shield', 14)} 栖选官方自营 <i></i> 好物，自在选</span><div><a href="/orders">我的订单</a><i></i><a href="/member">会员权益</a><i></i><a href="/showrooms">${icon('pin', 14)} 门店查询</a></div></div></div>
  <div class="head-main"><div class="wrap head-inner">${brand}
  <form class="search-form" data-form="search"><label class="sr-only" for="search">搜索商品</label>${icon('search', 18)}<input id="search" name="q" value="${esc(query)}" placeholder="搜索您想要的好物"><button>搜索</button></form>
  <div class="head-actions"><a href="/member" aria-label="会员中心">${icon('user')}<span>${profile ? '我的账户' : '登录 / 注册'}</span></a><button data-action="cart" aria-label="打开购物袋">${icon('bag')}<span>购物袋</span><b>${cartCount}</b></button></div></div></div>
  <div class="navigation"><div class="wrap nav-inner"><a href="/shop" class="all-categories">${icon('grid', 17)} 全部分类</a><nav aria-label="主导航">${navigation.map(([url, name]) => `<a class="${path === url ? 'selected' : ''}" href="${url}">${name}</a>`).join('')}</nav><span class="nav-promise">${icon('shield', 15)} 自营精选 · 正品保障</span></div></div>`;
}
export function footer() {
  return `<footer><div class="wrap"><div class="footer-promise"><span>${icon('shield')}<b>官方自营</b> 精选好物</span><span>${icon('truck')}<b>满 ¥199 包邮</b> 自提免运费</span><span>${icon('pin')}<b>线下体验</b> 展厅同款可购</span></div><div class="footer-end">${brand}<div><a href="/orders">订单查询</a><a href="/showrooms">线下展厅</a><a href="/admin">运营后台</a></div><small>© ${new Date().getFullYear()} 栖选商城</small></div></div></footer>
  <nav class="mobile-tabs" aria-label="快捷导航"><a href="/">${icon('home')}首页</a><a href="/shop">${icon('grid')}分类</a><button data-action="cart">${icon('bag')}购物袋</button><a href="/member">${icon('user')}我的</a></nav>`;
}
const heroSlides = [
  { label: '栖选好物 · 本期主推', title: '好物，自在选', description: '沉浸好声音，日常也有新体验。', detail: 'Air Pro 无线降噪耳机', href: '/p/air', cta: '立即选购', art: 'hero' },
  { label: '栖选生活 · 线下体验', title: '好物，亲手试', description: '先到展厅体验，再决定带哪件回家。', detail: '上海 · 静安 / 杭州 · 湖滨', href: '/showrooms', cta: '查看展厅', art: 'showroom' },
  { label: '栖选直播 · 官方精选', title: '好物，现场看', description: '跟着官方直播，看看商品在日常里的样子。', detail: '好物体验间', href: '/live', cta: '进入直播间', art: 'headphones' },
];
export function hero(slide) {
  const item = heroSlides[slide];
  return `<section class="hero hero-${item.art}" aria-label="精选活动"><div class="hero-copy"><span class="hero-overline"><i></i>${item.label}</span><h1>${item.title}</h1><p>${item.description}</p><div class="hero-detail">${item.detail}</div><a class="hero-button" href="${item.href}">${item.cta} ${icon('arrow', 16)}</a></div>
  <div class="hero-dots">${heroSlides.map((_, i) => `<button data-action="slide" data-index="${i}" class="${i === slide ? 'active' : ''}" aria-label="活动 ${i + 1}" aria-pressed="${i === slide}"></button>`).join('')}</div>
  <div class="hero-arrows"><button data-action="slide" data-index="${(slide + 2) % 3}" aria-label="上一张">${icon('left', 19)}</button><button data-action="slide" data-index="${(slide + 1) % 3}" aria-label="下一张">${icon('right', 19)}</button></div></section>`;
}
export function card(p, { deal, active, channel = 'storefront', profile } = {}) {
  const isFlash = Boolean(deal && active && deal.remaining > 0);
  const price = deal ? deal.price : profile ? p.memberPrice : p.price;
  const url = '/p/' + p.id + (isFlash ? '?offer=flash' : channel === 'storefront' ? '' : '?via=' + channel);
  const stock = Math.min(p.stock, deal?.remaining ?? p.stock);
  return `<article class="product-card ${deal ? 'deal-card' : ''}">
    <a class="product-img" href="${url}"><img src="${pic(p.image)}" alt="${esc(p.title)}" loading="lazy">${deal ? '<span class="product-badge">闪购价</span>' : p.badge === '本周热卖' ? '<span class="product-badge green">热卖</span>' : ''}</a>
    <div class="product-copy"><a href="${url}" class="product-title">${esc(p.title)}</a><p>${esc(p.subtitle)}</p>
    <div class="price-line"><strong><small>¥</small>${money(price)}</strong><del>¥${money(p.listPrice)}</del>${!deal && profile ? '<span class="pill">会员价</span>' : ''}</div>
    ${deal ? `<div class="inventory"><span><i style="width:${Math.round(100 * (1 - deal.remaining / deal.capacity))}%"></i></span><small>${stock ? '仅剩 ' + stock + ' 件' : '已售罄'}</small></div>` : ''}
    </div><button class="product-add" aria-label="${deal ? '抢购' : '加入购物袋'} ${esc(p.title)}" data-action="add" data-id="${p.id}" data-channel="${channel}" ${isFlash ? 'data-flash="yes"' : ''} ${!stock || (deal && !isFlash) ? 'disabled' : ''}>${icon('plus', 17)}</button></article>`;
}
export const flashActive = (shop, now) => shop.flash && shop.flash.start <= now && now < shop.flash.end;
export function countdown(shop, now) {
  if (!shop.flash || now >= shop.flash.end) return '<span class="timer-label">本场已结束</span>';
  const total = Math.max(0, Math.ceil(((now < shop.flash.start ? shop.flash.start : shop.flash.end) - now) / 1000));
  const fmt = t => String(t).padStart(2, '0');
  return `<span class="timer-label">${now < shop.flash.start ? '距开始' : '距结束'}</span><b>${fmt(Math.floor(total / 3600))}</b><i>:</i><b>${fmt(Math.floor(total % 3600 / 60))}</b><i>:</i><b>${fmt(total % 60)}</b>`;
}
export function flashSection(shop, now, home = false) {
  const cards = shop.flash?.deals.flatMap(deal => {
    const p = shop.products.find(item => item.id === deal.product);
    return p ? [card(p, { deal, active: flashActive(shop, now), channel: 'flash' })] : [];
  }) ?? [];
  return `<section class="flash-section"><div class="section-head"><div class="title-line"><span class="section-icon red">${icon('bolt', 22)}</span><h2>限时秒杀</h2><div class="countdown" aria-label="活动倒计时">${countdown(shop, now)}</div></div>${home ? `<a class="more" href="/flash">查看全部 ${icon('right', 16)}</a>` : ''}</div>
  <div class="product-grid">${cards.join('')}</div>${cards.length ? '' : empty('本场活动暂无商品')}</section>`;
}
export function home(shop, now, slide, profile) {
  return `${hero(slide)}<section class="shortcuts" aria-label="商城服务">${entry.map(([url, ico, name, line, color]) => `<a href="${url}"><span class="shortcut-icon ${color}">${icon(ico, 23)}</span><span><b>${name}</b><small>${line}</small></span></a>`).join('')}</section>${flashSection(shop, now, true)}
  <section class="promotions" aria-label="直播和展厅"><a class="live-banner" href="/live"><span class="feature-label">${icon('live', 16)} ${shop.live.status === 'live' ? '直播中' : shop.live.status === 'scheduled' ? '直播预告' : '直播回放'}</span><h2>栖选直播间</h2><p>边看边挑，喜欢的好物直接下单</p><span class="light-link">进入直播间 ${icon('arrow', 17)}</span></a><a class="showroom-banner" href="/showrooms"><span class="feature-label">${icon('pin', 16)} 线下体验</span><h2>相约栖选展厅</h2><p>到店体验，扫码选购同款</p><span class="light-link">查找展厅 ${icon('arrow', 17)}</span></a></section>
  <section class="curated"><div class="section-head"><div class="title-line"><span class="section-icon">${icon('bag', 21)}</span><h2>为你精选</h2></div><a class="more" href="/shop">浏览商品 ${icon('right', 16)}</a></div><div class="product-grid">${[shop.products[0], shop.products[4], shop.products[5], shop.products[7]].filter(Boolean).map(p => card(p, { profile })).join('')}</div></section>`;
}
export function listing(shop, params, profile) {
  const term = params.get('q')?.trim() || '';
  const category = params.get('category') || '';
  const sort = params.get('sort') || 'featured';
  const price = p => profile ? p.memberPrice : p.price;
  const products = shop.products.filter(p => (!category || p.category === category) &&
    term.toLowerCase().split(/\s+/).every(word => (p.title + p.subtitle + p.category).toLowerCase().includes(word)));
  if (sort !== 'featured') products.sort((a, b) => (price(a) - price(b)) * (sort === 'asc' ? 1 : -1));
  const filterLink = next => '/shop?' + new URLSearchParams({ ...(term ? { q: term } : {}), ...(next ? { category: next } : {}), ...(sort !== 'featured' ? { sort } : {}) });
  return `${pageTitle(term ? '搜索「' + esc(term) + '」' : '全部商品', '栖选自营生活好物')}
  <div class="filters"><div>${['', ...shop.categories].map(c => `<a href="${esc(filterLink(c))}" class="${category === c ? 'chosen' : ''}">${c || '全部'}</a>`).join('')}</div><label>排序 <select data-control="sort"><option value="featured">默认推荐</option><option value="asc" ${sort === 'asc' ? 'selected' : ''}>价格从低到高</option><option value="desc" ${sort === 'desc' ? 'selected' : ''}>价格从高到低</option></select></label></div>
  ${products.length ? `<div class="product-grid">${products.map(p => card(p, { profile })).join('')}</div>` : empty('没有找到符合条件的商品', '/shop', '查看全部商品')}`;
}
export function detail(p, shop, now, params, profile) {
  if (!p) return empty('商品已经下架或不存在');
  const offer = params.get('offer') === 'flash';
  const deal = offer && flashActive(shop, now) && shop.flash.deals.find(d => d.product === p.id && d.remaining > 0);
  const channel = deal ? 'flash' : ['showroom', 'live'].includes(params.get('via')) ? params.get('via') : 'storefront';
  const price = deal ? deal.price : profile ? p.memberPrice : p.price;
  return `<div class="breadcrumb"><a href="/">首页</a> ${icon('right', 14)} <a href="/shop">全部商品</a> ${icon('right', 14)} ${esc(p.title)}</div>
  <section class="detail"><img src="${pic(p.image)}" alt="${esc(p.title)}"><div class="detail-info"><span class="pill">${esc(p.category)}</span><h1>${esc(p.title)}</h1><p>${esc(p.subtitle)}</p><div class="detail-price"><strong>¥${money(price)}</strong><del>¥${money(p.listPrice)}</del> <span>${deal ? '秒杀价' : profile ? '会员价' : '自营价'}</span></div><p>${offer && !deal ? '本场秒杀优惠已结束，当前为在售价格。' : profile || deal ? '下单完成后可获得积分' : '注册会员享 ¥' + money(p.memberPrice) + ' 会员价'}</p>
  <div class="detail-actions">${btn('加入购物袋', 'add', `data-id="${p.id}" data-channel="${channel}" ${deal ? 'data-flash="yes"' : ''} ${p.stock ? '' : 'disabled'}`, 'subtle')}${btn(p.stock ? '立即购买' : '已售罄', 'buy', `data-id="${p.id}" data-channel="${channel}" ${deal ? 'data-flash="yes"' : ''} ${p.stock ? '' : 'disabled'}`, 'primary')}</div><p class="detail-foot">${icon('box', 17)} 库存 ${p.stock} 件 · 满 ¥199 包邮 · 支持展厅自提</p></div></section>`;
}
export function livePage(shop, profile) {
  const live = shop.live;
  return `${pageTitle('栖选直播间', '官方选品与商品演示')}<section class="live-room"><div class="player">${live.status === 'scheduled' ? `<div>${icon('clock', 36)}<p>按直播预告开启后观看</p></div>` : `<video controls playsinline preload="metadata" poster="/media/hero.webp" src="${esc(live.source)}" aria-label="栖选直播间"></video><p class="video-error" hidden>播放失败，请检查视频地址或更换支持该格式的浏览器。</p>`}</div><div class="live-info"><span class="pill">${({ live: '直播中', replay: '回放', scheduled: '待开播' })[live.status]}</span><h2>${esc(live.title)}</h2><p>主播 ${esc(live.host)}</p><a class="button subtle" href="#live-products">查看直播商品 ${icon('down', 16)}</a></div></section>
  <section class="curated" id="live-products"><div class="section-head"><h2>直播商品</h2></div><div class="product-grid">${live.products.map(id => shop.products.find(p => p.id === id)).filter(Boolean).map(p => card(p, { channel: 'live', profile })).join('')}</div></section>`;
}
export function showroomPage(shop, storeId, profile) {
  const selected = shop.showrooms.find(s => s.id === storeId);
  return `${pageTitle('线下展厅', '到店体验同款好物，扫码下单或到店自提')}<div class="store-grid">${shop.showrooms.map(store => `<article class="store-card ${storeId === store.id ? 'selected-store' : ''}"><div class="store-art"><span>${icon('pin', 17)} ${esc(store.city)}</span></div><div class="store-body"><h2>${esc(store.name)}</h2><p>${esc(store.address)}</p><p>${esc(store.hours)}</p><div><a class="button primary" href="/showrooms?store=${store.id}">查看展厅同款</a> ${btn(icon('scan', 18) + ' 展厅码', 'qr', `data-id="${store.id}"`)}</div></div></article>`).join('')}</div>
  ${selected ? `<section class="curated"><div class="section-head"><h2>${esc(selected.city)}展厅同款</h2></div><div class="product-grid">${selected.products.map(id => shop.products.find(p => p.id === id)).filter(Boolean).map(p => card(p, { channel: 'showroom', profile })).join('')}</div></section>` : ''}`;
}
