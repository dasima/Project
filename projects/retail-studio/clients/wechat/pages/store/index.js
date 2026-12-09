const { storefront } = require('../../config');
const validStore = /^(sh-jingan|hz-hubin)$/;
const validRef = /^[A-Fa-f0-9]{12}$/;

Page({
  data: { url: '', error: '' },
  onLoad(options) {
    if (!/^https:\/\/[^/]+$/.test(storefront) || storefront === 'https://shop.example.com') {
      this.setData({ error: '请配置小程序的商城 HTTPS 业务域名' });
      return;
    }
    let scene = '';
    try { scene = decodeURIComponent(options.scene || ''); } catch { /* Ignore malformed scan data. */ }
    const store = validStore.test(options.store) ? options.store : validStore.test(scene) ? scene : '';
    const ref = validRef.test(options.ref) ? options.ref : validRef.test(scene) ? scene : '';
    const query = [store ? 'store=' + store : '', ref ? 'ref=' + ref : ''].filter(Boolean).join('&');
    this.setData({ url: storefront + (store ? '/showrooms' : '/') + (query ? '?' + query : '') });
  },
  onShareAppMessage(event) {
    const target = event.webViewUrl || '';
    const scoped = target.startsWith(storefront + '/') ? target : '';
    const urlRef = /[?&]ref=([a-f0-9]{12})(?:&|$)/i.exec(scoped)?.[1];
    const store = /[?&]store=([a-z-]+)(?:&|$)/.exec(scoped)?.[1];
    const query = [validRef.test(urlRef) ? 'ref=' + urlRef : '', validStore.test(store) ? 'store=' + store : ''].filter(Boolean).join('&');
    return { title: '栖选商城 · 好物，自在选', path: '/pages/store/index' + (query ? '?' + query : '') };
  },
});
