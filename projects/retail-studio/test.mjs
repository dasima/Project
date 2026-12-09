import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const temp = mkdtempSync(join(tmpdir(), 'qixuan-test-'));
const executable = process.env.RETAIL_TEST_BINARY || join(temp, process.platform === 'win32' ? 'retail.exe' : 'retail');
after(() => rmSync(temp, { recursive: true, force: true }));
if (!process.env.RETAIL_TEST_BINARY) {
  execFileSync('go', ['build', '-o', executable, '.'], { cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: 'inherit' });
}

async function setup(t, options = {}) {
  const server = spawn(executable, [], { env: { ...process.env, RETAIL_HOST: '127.0.0.1', RETAIL_PORT: '0',
    RETAIL_DB: join(mkdtempSync(join(temp, 'db-')), 'retail.sqlite'), RETAIL_PUBLIC_URL: '',
    RETAIL_ADMIN_PASSWORD: 'qx-local-2026', RETAIL_DEMO_PAYMENT: options.demoPayment === false ? '0' : '1' },
    stdio: ['ignore', 'pipe', 'inherit'] });
  const done = once(server, 'close');
  t.after(async () => { server.kill(); await done; });
  const lines = createInterface({ input: server.stdout });
  const root = await Promise.race([
    once(lines, 'line').then(([line]) => {
      const address = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      assert.ok(address, line);
      return address;
    }),
    done.then(([code]) => { throw new Error('Go server exited before startup: ' + code); }),
  ]);
  function client() {
    const cookies = new Map();
    return async (path, data, status = 200) => {
      const headers = { cookie: [...cookies.values()].join('; ') };
      if (data !== undefined) headers['Content-Type'] = 'application/json';
      const response = await fetch(root + '/api/' + path, data === undefined ? { headers } :
        { headers, method: 'POST', body: JSON.stringify(data) });
      for (const entry of response.headers.getSetCookie()) {
        const first = entry.split(';')[0];
        cookies.set(first.split('=')[0], first);
      }
      const value = await response.json();
      assert.equal(response.status, status, path + ': ' + JSON.stringify(value));
      return value;
    };
  }
  return { root, client };
}
const pw = 'test-123456';
const signup = (client, name, ref) => client('signup', { account: name + '@example.com', password: pw, name, ref });
const pickup = (items, request) => ({ items, request, delivery: 'pickup', showroom: 'sh-jingan', channel: 'showroom', contact: '顾客', phone: '13800000000' });

test('展厅扫码、秒杀、自提、积分抵扣及一级佣金退款闭环', async t => {
  const { root, client } = await setup(t);
  const grand = client(), promoter = client(), buyer = client(), operator = client();
  await signup(grand, 'grand');
  await signup(promoter, 'promoter', (await grand('profile')).code);
  await signup(buyer, 'buyer', (await promoter('profile')).code);
  await operator('admin/login', { password: 'qx-local-2026' });
  const scan = await fetch(root + '/s/sh-jingan', { redirect: 'manual' });
  assert.equal(scan.headers.get('location'), '/showrooms?store=sh-jingan');
  const qr = await fetch(root + '/api/showroom/qr?store=sh-jingan');
  assert.match(await qr.text(), /viewBox="0 0 45 45"/);
  await buyer('showroom/visit', { store: 'sh-jingan' });
  await buyer('showroom/visit', { store: 'sh-jingan' });

  const item = { id: 'bottle', quantity: 1, flash: true };
  const before = await buyer('shop');
  const input = pickup([item], 'first-order-123');
  const quote = await buyer('quote', input);
  assert.equal(quote.total, 7900);
  await buyer('orders', { ...input, expectedTotal: 1 }, 409);
  const placed = await buyer('orders', { ...input, expectedTotal: quote.total }, 201);
  const retry = await buyer('orders', { ...input, expectedTotal: quote.total }, 201);
  assert.equal(retry.id, placed.id);
  assert.equal((await buyer('shop')).flash.deals[0].remaining, before.flash.deals[0].remaining - 1);
  await promoter('orders/' + placed.id + '/pay', {}, 404);
  await buyer('orders/' + placed.id + '/pay', {});
  await operator('admin/orders/' + placed.id + '/pickup', {});
  await operator('admin/orders/' + placed.id + '/collected', {});
  await operator('admin/orders/' + placed.id + '/collected', {});
  assert.equal((await buyer('profile')).points, 79);
  assert.equal((await promoter('profile')).commission, 395);
  assert.equal((await grand('profile')).commission, 0);
  await grand('payouts', { amount: 1 }, 409);
  const payout = await promoter('payouts', { amount: 195 }, 201);
  assert.equal((await promoter('profile')).commissionBalance, 200);
  await operator('admin/payout', { id: payout.id, status: 'paid', reference: 'DEMO-195' });
  assert.equal((await promoter('profile')).payouts[0].status, 'paid');
  assert.equal((await operator('admin/data')).analytics[0].visits, 1);
  assert.equal((await operator('admin/data')).analytics[0].orders, 1);

  const second = { ...pickup([{ id: 'air', quantity: 1 }], 'second-order-123'), pointsUsed: 79, channel: 'live' };
  const secondQuote = await buyer('quote', second);
  assert.equal(secondQuote.total, 37900 - 79);
  const repeat = await buyer('orders', { ...second, expectedTotal: secondQuote.total }, 201);
  assert.equal((await buyer('profile')).points, 0);
  await buyer('orders/' + repeat.id + '/cancel', {});
  assert.equal((await buyer('profile')).points, 79);
  await operator('admin/orders/' + placed.id + '/refund', {});
  await operator('admin/orders/' + placed.id + '/refund', {});
  assert.equal((await buyer('profile')).points, 0);
  assert.equal((await promoter('profile')).commission, 0);
  assert.equal((await promoter('profile')).commissionBalance, -195);
  assert.equal((await buyer('shop')).flash.deals[0].remaining, before.flash.deals[0].remaining);
  assert.equal((await operator('admin/data')).analytics[0].orders, 0);
});

test('秒杀并发限量、活动底价、常规快递履约', async t => {
  const { client } = await setup(t);
  const first = client(), second = client(), operator = client();
  await signup(first, 'first');
  await signup(second, 'second');
  await operator('admin/login', { password: 'qx-local-2026' });
  const campaign = { start: Date.now() - 1000, end: Date.now() + 60000 };
  await operator('admin/flash', { ...campaign, deals: [{ product: 'bottle', price: 1, limit: 1 }] }, 400);
  await operator('admin/flash', { ...campaign, deals: [{ product: 'bottle', price: 7900, limit: 1 }] });
  const old = (await operator('admin/data')).products.find(p => p.id === 'bottle');
  assert.match((await operator('admin/product', { ...old, floor: 8000 }, 400)).error, /当前秒杀冲突/);
  const item = { id: 'bottle', quantity: 1, flash: true };
  const claim = client => client('orders', { ...pickup([item], 'claim-stock-1234'), expectedTotal: 7900 }, 201);
  const reservations = await Promise.allSettled([claim(first), claim(second)]);
  assert.equal(reservations.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(reservations.find(result => result.status === 'rejected').reason.message, /余量不足/);
  assert.equal((await first('shop')).flash.deals[0].remaining, 0);
  const ship = { items: [{ id: 'lamp', quantity: 1 }], contact: '收件人', phone: '13800000000', address: '静安区演示地址六十八号', request: 'delivery-flow-12' };
  const quote = await second('quote', ship);
  assert.equal(quote.total, 19900);
  const order = await second('orders', { ...ship, expectedTotal: quote.total }, 201);
  await second('orders/' + order.id + '/pay', {});
  await operator('admin/orders/' + order.id + '/ship', { tracking: 'SIM123' });
  await second('orders/' + order.id + '/receive', {});
  assert.equal((await second('profile')).points, 189);
});
