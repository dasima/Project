import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('an order credits once, invalid jobs do not debit, and provider failure refunds exactly once', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'frames-'));
  const requests = [];
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'), key: req.headers['idempotency-key'] });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v3/chat/completions') res.end(JSON.stringify({ choices: [{ message: { content: '脚本' } }] }));
    else if (req.method === 'POST') res.end(JSON.stringify({ id: 'test-task' }));
    else res.end(JSON.stringify({ status: 'failed' }));
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const server = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', NODE_ENV: 'test', DEMO_MODE: '1', DATA_DIR: dataDir,
      ADMIN_EMAIL: 'owner@example.test', ADMIN_SETUP_CODE: 'test-setup', WEB_ORIGIN: '',
      SEED_BASE_URL: `http://127.0.0.1:${provider.address().port}/api/v3`, SEED_API_KEY: 'test-key',
      SEED_TEXT_MODEL: 'test-text', SEED_MODEL_2_FAST: 'test-video', STUDIO_GATEWAY_URL: '' },
  });
  t.after(async () => {
    provider.closeAllConnections();
    provider.close();
    if (server.exitCode === null && server.signalCode === null) { const stopped = once(server, 'exit'); server.kill(); await stopped; }
    await rm(dataDir, { recursive: true, force: true });
  });
  const [startup] = await once(server.stdout, 'data');
  const base = startup.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(base);

  async function api(path, { cookie, data } = {}) {
    const response = await fetch(`${base}/api/${path}`, { method: data ? 'POST' : 'GET',
      headers: { ...(cookie ? { Cookie: cookie } : {}), 'Content-Type': 'application/json' }, body: data ? JSON.stringify(data) : undefined });
    return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0], value: await response.json() };
  }
  const member = await api('register', { data: { email: 'member@example.test', password: 'local-check-123' } });
  const admin = await api('register', { data: { email: 'owner@example.test', password: 'local-check-456', adminCode: 'test-setup' } });
  assert.equal(member.status, 200);
  assert.equal(admin.value.user.role, 'admin');
  const cookie = member.cookie;
  const input = { kind: 'original', prompt: '测试短片', model: 'seed-2-fast', requestId: randomUUID() };
  assert.equal((await api('jobs', { cookie, data: input })).status, 403);

  const order = await api('orders', { cookie, data: { plan: 'creator' } });
  assert.equal(order.value.status, 'pending');
  const settle = { data: { id: order.value.id } };
  assert.equal((await api('admin/settle', { cookie, ...settle })).status, 403);
  const confirmations = await Promise.all(Array.from({ length: 2 }, () => api('admin/settle', { cookie: admin.cookie, ...settle })));
  assert.ok(confirmations.every(item => item.value.status === 'paid'));
  assert.equal((await api('dashboard', { cookie })).value.user.credits, 1500);

  const jobs = await Promise.all(Array.from({ length: 2 }, () => api('jobs', { cookie, data: input })));
  assert.ok(jobs.every(item => item.value.id === input.requestId));
  assert.equal((await api('dashboard', { cookie })).value.user.credits, 1440);
  const timeout = Date.now() + 10000;
  let dashboard;
  do {
    await delay(250);
    dashboard = (await api('dashboard', { cookie })).value;
  } while (dashboard.jobs[0].status !== 'failed' && Date.now() < timeout);
  assert.equal(dashboard.jobs[0].status, 'failed');
  assert.equal(dashboard.user.credits, 1500);
  const ledger = await api('credits', { cookie });
  assert.deepEqual(ledger.value.map(entry => entry.amount).sort((a, b) => a - b), [-60, 60, 1500]);
  assert.equal(requests.filter(item => item.path === '/api/v3/contents/generations/tasks').length, 1);
  assert.equal(requests[1].body.model, 'test-video');
  assert.equal(requests[1].key, input.requestId);
});
