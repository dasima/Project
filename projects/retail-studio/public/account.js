import { icon } from './icons.js';
import { esc, money, date, pic, empty, pageTitle, btn, statusNames } from './views.js';

const ledgerTitles = { points_use: '订单积分抵扣', points_earn: '订单奖励积分', points_return: '退还抵扣积分', points_reversal: '退款冲回积分', commission: '直邀订单佣金', commission_reversal: '退款冲回佣金' };
const payoutLabels = { requested: '待处理', paid: '已结算', rejected: '已驳回' };
function ledger(entries, commissions = false) {
  const rows = entries.filter(item => item.type.startsWith('commission') === commissions);
  if (!rows.length) return '<p class="muted">暂无记录</p>';
  return `<ul class="ledger">${rows.map(row => `<li><span>${ledgerTitles[row.type]}<small>${date(row.created)} · ${esc(row.orderId)}</small></span><strong>${row.amount > 0 ? '+' : ''}${commissions ? '¥' + money(row.amount) : row.amount}</strong></li>`).join('')}</ul>`;
}
export function login(signup = false, ref = '', admin = false) {
  if (admin) return `${pageTitle('栖选运营后台')}<form class="form-box auth-box" data-form="admin-login"><h2>运营登录</h2><label>运营口令<input type="password" name="password" autocomplete="current-password" required></label><button class="button primary">登录后台</button><p class="form-error" role="alert"></p></form>`;
  return `<form class="form-box auth-box" data-form="${signup ? 'signup' : 'login'}"><h2>${signup ? '注册栖选会员' : '登录栖选会员'}</h2>
    ${signup ? '<label>昵称<input name="name" maxlength="30" placeholder="选填"></label>' : ''}
    <label>手机号或邮箱<input name="account" autocomplete="username" required maxlength="64"></label>
    <label>密码<input name="password" type="password" minlength="8" maxlength="100" autocomplete="${signup ? 'new-password' : 'current-password'}" required></label>
    ${signup ? `<label>推广码<input name="ref" maxlength="24" value="${esc(ref)}" placeholder="选填"></label>` : ''}
    <button class="button primary">${signup ? '注册' : '登录'}</button>
    <p class="form-error" role="alert"></p><button type="button" class="text-button" data-action="auth-mode">${signup ? '已有账号，去登录' : '没有账号，立即注册'}</button></form>`;
}
export function account(profile) {
  return `${pageTitle('会员中心')}<div class="member-card"><span>${icon('crown')} ${esc(profile.level)}</span><h2>${esc(profile.name)}</h2><p>累计有效消费 ¥${money(profile.purchased)}</p></div>
    <div class="metrics"><article><p>积分余额</p><strong>${profile.points}</strong><small>100 积分抵扣 ¥1，每单最多抵扣商品金额的 10%</small></article><article><p>会员权益</p><strong>专享好价</strong><small>订单完成后，每实付 ¥1 商品金额获 1 积分</small></article></div>
    <div class="account-links"><a class="button primary" href="/orders">我的订单</a><a class="button subtle" href="/referral">邀请有礼</a>${btn('退出登录', 'logout')}</div>
    <section class="sheet"><h2>积分明细</h2>${ledger(profile.ledger)}</section>`;
}
export function referral(profile) {
  const share = location.origin + '/?ref=' + profile.code;
  return `${pageTitle('邀请有礼', '朋友通过你的链接注册，直邀订单完成后计入一级推广佣金。')}
    <div class="metrics"><article><p>累计佣金</p><strong>¥${money(profile.commission)}</strong><small>可结算余额 ¥${money(profile.commissionBalance)} · 直邀实付商品额的 5% 记账</small></article><article><p>直接邀请</p><strong>${profile.invited} 人</strong><small>好友首次注册时绑定推广关系</small></article></div>
    <div class="sheet share"><label>我的邀请链接<input readonly value="${esc(share)}"></label>${btn(icon('copy', 17) + ' 复制邀请链接', 'copy', `data-value="${esc(share)}"`, 'primary')}</div>
    <section class="sheet"><h2>佣金明细</h2>${ledger(profile.ledger, true)}</section>
    <section class="sheet"><h2>佣金结算</h2>${profile.commissionBalance > 0 ? `<form class="inline-form" data-form="payout"><label>结算金额（元）<input name="amount" type="number" step="0.01" min="0.01" max="${profile.commissionBalance / 100}" required></label><button class="button primary">申请结算</button><p class="form-error" role="alert"></p></form>` : ''}
    ${profile.payouts.length ? `<ul class="ledger">${profile.payouts.map(item => `<li><span>${payoutLabels[item.status]}<small>${date(item.created)} · ${item.id}${item.reference ? ' · 凭证 ' + esc(item.reference) : ''}</small></span><strong>¥${money(item.amount)}</strong></li>`).join('')}</ul>` : '<p class="muted">暂无结算记录</p>'}</section>`;
}
export function orders(data, { admin = false, demoPayment = true, stores = [] } = {}) {
  if (!data.length) return empty('暂时没有订单');
  return `<div class="orders">${data.map(order => {
    const acts = [];
    const info = `data-id="${esc(order.id)}"`;
    const action = (label, key, cls = 'subtle') => btn(label, 'order-action', `${info} data-order-action="${key}" ${admin ? 'data-admin="yes"' : ''}`, cls);
    if (!admin && order.status === 'pending') {
      if (demoPayment) acts.push(action('模拟支付', 'pay', 'primary'));
      acts.push(action('取消订单', 'cancel'));
    }
    if (!admin && order.status === 'shipped') acts.push(action('确认收货', 'receive', 'primary'));
    if (admin && order.status === 'paid') acts.push(action(order.delivery === 'pickup' ? '备货完成' : '发货', order.delivery === 'pickup' ? 'pickup' : 'ship', 'primary'));
    if (admin && order.status === 'ready') acts.push(action('核销自提', 'collected', 'primary'));
    if (admin && ['paid', 'completed'].includes(order.status)) acts.push(action('确认退款', 'refund'));
    return `<article class="order"><header><span><b>${esc(order.id)}</b> · ${date(order.created)}</span><b>${statusNames[order.status]}</b></header><div class="order-items">${order.items.map(item => `<div><img src="${pic(item.image)}" alt=""><span>${esc(item.title)}<small>单价 ¥${money(item.price)} · 数量 ${item.quantity}</small></span></div>`).join('')}</div><p class="order-meta">${order.delivery === 'pickup' ? '展厅自提' : '快递配送'}${order.tracking ? ' · 运单号 ' + esc(order.tracking) : ''}${order.pointsUsed ? ' · 抵扣 ' + order.pointsUsed + ' 积分' : ''}${admin ? ' · 来源 ' + esc(({ storefront: '商城', flash: '秒杀', live: '直播', showroom: '展厅' })[order.channel]) : ''}</p>
    ${admin ? `<p class="order-meta">${esc(order.contact)} · ${esc(order.phone)} · ${esc(order.delivery === 'ship' ? order.address : stores.find(store => store.id === order.showroom)?.name)}</p>` : ''}
    <footer><span>${order.status === 'pending' ? '应付' : '订单金额'} <strong>¥${money(order.total)}</strong></span><div>${acts.join('')}</div></footer></article>`;
  }).join('')}</div>`;
}
export function adminView(data, tab) {
  const tabs = { orders: '订单履约', products: '商品与价格', flash: '秒杀排期', live: '直播配置', showrooms: '展厅统计', payouts: '佣金结算' };
  let content;
  if (tab === 'products') {
    const fields = { listPrice: '划线价', price: '常规售价', memberPrice: '会员价', floor: '活动底价', stock: '库存' };
    function productForm(p) {
      return `<form class="form-box" data-form="admin-product"><div class="admin-product-title">${p ? `<img src="${pic(p.image)}" alt="">` : ''}<h3>${p ? esc(p.title) : '新增商品'}</h3></div><input type="hidden" name="id" value="${p?.id ?? ''}">
      <div class="form-grid"><label>商品名称<input name="title" maxlength="65" value="${esc(p?.title)}" required></label><label>品类<select name="category">${data.categories.map(c => `<option ${c === p?.category ? 'selected' : ''}>${c}</option>`).join('')}</select></label></div>
      <label>商品简介<input name="subtitle" maxlength="90" value="${esc(p?.subtitle)}"></label><label>商品图片<input name="picture" type="file" accept="image/jpeg,image/png,image/webp" ${p ? '' : 'required'}></label>
      <div class="form-grid">${Object.entries(fields).map(([key, title]) => `<label>${title}<input name="${key}" type="number" min="${key === 'stock' ? 0 : .01}" step="${key === 'stock' ? 1 : .01}" required value="${p ? key === 'stock' ? p[key] : p[key] / 100 : ''}"></label>`).join('')}</div>
      <label class="check"><input type="checkbox" name="active" ${p?.active !== 0 ? 'checked' : ''}> 上架销售</label><button class="button primary">${p ? '保存商品' : '新增商品'}</button><p class="form-error" role="alert"></p></form>`;
    }
    content = `<div class="admin-cards">${productForm(null)}${data.products.map(productForm).join('')}</div>`;
  } else if (tab === 'flash') {
    const local = value => new Date(value + 8 * 3600000).toISOString().slice(0, 16);
    content = `<form class="form-box" data-form="admin-flash"><h2>发布秒杀活动</h2><p class="muted">活动时间使用北京时间。保存后切换到新场次。</p><div class="form-grid"><label>开始<input name="start" type="datetime-local" required value="${local(Date.now())}"></label><label>结束<input name="end" type="datetime-local" required value="${local(Date.now() + 86400000)}"></label></div>
      <div class="flash-editor">${data.products.filter(p => p.active).map(p => `<div><label class="check"><input type="checkbox" name="selected" value="${p.id}"> ${esc(p.title)}</label><label>秒杀价（元）<input name="price-${p.id}" type="number" step=".01" min=".01" placeholder="${p.floor / 100}"></label><label>限量<input name="limit-${p.id}" type="number" min="1" step="1" placeholder="${p.stock}"></label></div>`).join('')}</div><button class="button primary">发布活动</button><p class="form-error" role="alert"></p></form>`;
  } else if (tab === 'live') {
    const live = data.live;
    const states = { live: '直播中', replay: '回放', scheduled: '待开播' };
    content = `<form class="form-box" data-form="admin-live"><h2>直播间设置</h2><div class="form-grid"><label>标题<input name="title" required value="${esc(live.title)}"></label><label>主播<input name="host" required value="${esc(live.host)}"></label></div><label>直播状态<select name="status">${Object.entries(states).map(([key, label]) => `<option value="${key}" ${live.status === key ? 'selected' : ''}>${label}</option>`).join('')}</select></label><label>直播或回放的视频地址<input name="source" value="${esc(live.source)}"></label><fieldset><legend>直播商品</legend>${data.products.filter(p => p.active).map(p => `<label class="check"><input type="checkbox" name="products" value="${p.id}" ${live.products.includes(p.id) ? 'checked' : ''}> ${esc(p.title)}</label>`).join('')}</fieldset><button class="button primary">保存直播间</button><p class="form-error" role="alert"></p></form>`;
  } else if (tab === 'showrooms') {
    content = `<div class="admin-cards">${data.analytics.map(store => `<form class="form-box" data-form="admin-showroom"><h3>${esc(store.name)}</h3><input type="hidden" name="id" value="${store.id}">
    <p class="muted">访问设备数 ${store.visits} · 有效订单 ${store.orders} · 成交 ¥${money(store.sales)}</p>${btn('打开下载码', 'qr', `data-id="${store.id}"`)}
    <label>展厅名称<input name="name" required maxlength="55" value="${esc(store.name)}"></label><label>地址<input name="address" required maxlength="120" value="${esc(store.address)}"></label><label>营业时间<input name="hours" required maxlength="70" value="${esc(store.hours)}"></label>
    <fieldset><legend>展厅同款</legend>${data.products.filter(p => p.active).map(p => `<label class="check"><input type="checkbox" name="products" value="${p.id}" ${store.products.includes(p.id) ? 'checked' : ''}> ${esc(p.title)}</label>`).join('')}</fieldset>
    <button class="button primary">保存展厅</button><p class="form-error" role="alert"></p></form>`).join('')}</div>`;
  } else if (tab === 'payouts') {
    content = data.payouts.length ? `<div class="admin-cards">${data.payouts.map(item => `<form class="form-box" data-form="admin-payout">
      <h3>¥${money(item.amount)} · ${payoutLabels[item.status]}</h3><p class="muted">${esc(item.name)} · ${esc(item.account)} · ${date(item.created)}</p>
      <input type="hidden" name="id" value="${item.id}">${item.status === 'requested' ? `<label>处理方式<select name="status"><option value="paid">登记线下转账</option><option value="rejected">驳回申请</option></select></label><label>转账凭证号<input name="reference" maxlength="80"></label><button class="button primary">保存处理结果</button><p class="form-error" role="alert"></p>` : item.reference ? `<p class="muted">转账凭证 ${esc(item.reference)}</p>` : ''}
    </form>`).join('')}</div>` : '<section class="sheet"><p class="muted">暂无结算申请</p></section>';
  } else {
    content = orders(data.orders, { admin: true, stores: data.showrooms });
  }
  return `${pageTitle('栖选运营后台')}<div class="filters"><div>${Object.entries(tabs).map(([key, name]) => `<a class="${key === tab ? 'chosen' : ''}" href="/admin?tab=${key}">${name}</a>`).join('')}</div>${btn('退出后台', 'admin-logout')}</div>${content}`;
}
