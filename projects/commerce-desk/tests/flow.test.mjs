import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openStore } from '../store.mjs';

const app = fileURLToPath(new URL('../server.mjs', import.meta.url));
const basic = 'Basic ' + Buffer.from('operator:test-only').toString('base64');
const now = '2026-12-09T10:46:00+08:00';
const order = { id: 'order-1', at: now, status: '运输中', product: '耳机', quantity: 1, amount: 299 };

async function startApp(t, config = {}) {
  const child = spawn(process.execPath, [app], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', DB_PATH: ':memory:', APP_MODE: 'demo', ...config },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let diagnostic = '';
  child.stderr.on('data', chunk => { diagnostic += chunk; });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  });
  const origin = await new Promise((resolve, reject) => {
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk;
      const address = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (address) resolve(address);
    });
    child.once('error', reject);
    child.once('exit', code => reject(new Error('App exited with ' + code + ': ' + diagnostic)));
  });
  return async (path, { method = 'GET', body, auth, status = 200 } = {}) => {
    const response = await fetch(origin + path, {
      method, body: body && JSON.stringify(body),
      headers: {
        ...(auth && { authorization: auth }),
        ...(body && { 'content-type': 'application/json' }),
      },
      signal: AbortSignal.timeout(5000),
    });
    const raw = await response.text();
    assert.equal(response.status, status, raw);
    return response.headers.get('content-type').includes('application/json') ? JSON.parse(raw) : raw;
  };
}

test('demo serves the workbench and supports draft, send, read and status operations', async t => {
  const call = await startApp(t);
  assert.match(await call('/'), /客服工作台/);
  assert.match(await call('/styles.css'), /max-width: 720px/);
  assert.match(await call('/app.js'), /requestSubmit/);
  const workspace = await call('/api/workspace');
  assert.equal(workspace.mode, 'demo');
  assert.equal(workspace.conversations.length, 7);
  const path = '/api/conversations/' + workspace.conversations[0].id;
  const { record, suggestion } = await call(path);
  assert.equal(record.order.amount, 299);
  assert.match(suggestion.text, /顺丰速运/);
  const generated = await call(path + '/suggestion', { method: 'POST', body: {} });
  assert.equal(generated.source, 'demo');

  const read = await call(path + '/read', { method: 'POST', body: { latestId: record.messages.at(-1).id } });
  assert.equal(read.unread, 0);
  const payload = { text: generated.text, clientMessageId: 'test-send' };
  const request = { method: 'POST', body: payload, status: 201 };
  const [first, second] = await Promise.all([call(path + '/messages', request), call(path + '/messages', request)]);
  assert.equal(first.messages.length, record.messages.length + 1);
  assert.deepEqual(first, second);
  await call(path + '/messages', { ...request, body: { ...payload, text: '不同文本' }, status: 409 });
  const resolved = await call(path + '/status', { method: 'PATCH', body: { status: 'resolved' } });
  assert.equal(resolved.status, 'resolved');
});

test('live mode authenticates and preserves newer messages during platform callbacks and retries', async t => {
  let sends = 0;
  const upstream = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1');
    let result;
    if (path.pathname === '/v1/workflows/run') {
      assert.equal(request.headers.authorization, 'Bearer dify-test');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const input = JSON.parse(raw);
      assert.equal(input.inputs.question, '什么时候送到？');
      assert.equal(JSON.parse(input.inputs.context).platform, '拼多多');
      assert.equal(raw.includes('private-customer-1'), false);
      result = { data: { status: 'succeeded', outputs: { reply: '您好，我来核实订单。' } } };
    } else if (path.pathname === '/messages') {
      assert.equal(request.headers.authorization, 'Bearer channel-test');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      assert.equal(JSON.parse(raw).conversationId, 'thread-1');
      sends++;
      result = { id: 'channel-receipt', at: '2026-12-09T10:40:00+08:00' };
    } else {
      assert.equal(path.pathname, '/orders/order-1');
      assert.equal(path.searchParams.get('shopId'), 'shop-1');
      result = { ...order, status: '已经签收' };
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(result));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const origin = 'http://127.0.0.1:' + upstream.address().port;
  const call = await startApp(t, {
    APP_MODE: 'live', OPERATOR_USER: 'operator', OPERATOR_PASSWORD: 'test-only',
    PDD_GATEWAY_URL: origin, PDD_GATEWAY_TOKEN: 'channel-test', PDD_WEBHOOK_TOKEN: 'pdd-test',
    DOUYIN_WEBHOOK_TOKEN: 'douyin-test', DOUYIN_GATEWAY_URL: origin,
    DOUYIN_GATEWAY_TOKEN: 'channel-test', DOUYIN_SEND_ENABLED: 'false',
    DIFY_BASE_URL: origin + '/v1', DIFY_API_KEY: 'dify-test',
  });
  await call('/api/workspace', { status: 401 });
  assert.deepEqual((await call('/api/workspace', { auth: basic })).conversations, []);
  const event = {
    shopId: 'shop-1', shop: '测试店铺', conversationId: 'thread-1',
    customerId: 'private-customer-1', customerName: '客户',
    message: { id: 'message-1', author: 'customer', text: '什么时候送到？', at: now }, order,
  };
  const post = (path, body, auth = basic, status = 200) => call(path, { method: 'POST', body, auth, status });
  await post('/api/webhooks/pdd', event, 'Bearer douyin-test', 401);
  const { conversationId } = await post('/api/webhooks/pdd', event, 'Bearer pdd-test');
  await post('/api/webhooks/pdd', event, 'Bearer pdd-test');
  const alternate = await post('/api/webhooks/douyin', event, 'Bearer douyin-test');
  assert.notEqual(alternate.conversationId, conversationId);
  const path = '/api/conversations/' + conversationId;
  assert.equal((await call(path, { auth: basic })).record.messages.length, 1);
  assert.equal((await post(path + '/suggestion', {})).source, 'dify');
  assert.equal((await post(path + '/order', {})).order.status, '已经签收');
  const response = { text: '客服已回复', clientMessageId: 'actual-send-test' };
  const [first] = await Promise.all([
    post(path + '/messages', response, basic, 201), post(path + '/messages', response, basic, 201),
  ]);
  assert.equal(sends, 1);
  assert.equal(first.status, 'waiting');
  assert.equal(first.unread, 1);
  await post('/api/webhooks/pdd', {
    shopId: event.shopId, conversationId: event.conversationId,
    message: { id: 'channel-receipt', author: 'agent', text: response.text, at: '2026-12-09T10:40:00+08:00' },
  }, 'Bearer pdd-test');
  assert.equal((await call(path, { auth: basic })).record.messages.length, 2);
  await post('/api/conversations/' + alternate.conversationId + '/messages', response, basic, 409);
  assert.equal((await post('/api/conversations/' + alternate.conversationId + '/order', {})).order.status, '已经签收');
});

test('persisted databases are isolated by mode', async () => {
  const { mkdtemp, rm, rmdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const folder = await mkdtemp(join(tmpdir(), 'commerce-desk-'));
  const path = join(folder, 'test.sqlite');
  try {
    const first = openStore(path, true);
    first.update('pdd-chen', record => ({ ...record, status: 'resolved' }));
    first.close();
    const reopened = openStore(path, true);
    assert.equal(reopened.get('pdd-chen').status, 'resolved');
    reopened.close();
    assert.throws(() => openStore(path, false), /各自的数据库/);
  } finally {
    for (const suffix of ['', '-wal', '-shm']) await rm(path + suffix, { force: true });
    await rmdir(folder);
  }
});
