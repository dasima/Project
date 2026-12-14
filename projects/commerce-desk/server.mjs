import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoSuggestion } from './demo.mjs';
import { HttpError, platforms, secretMatches, setupIntegrations } from './integrations.mjs';
import { openStore } from './store.mjs';

const env = process.env;
const mode = env.APP_MODE || 'demo';
if (!['demo', 'live'].includes(mode)) throw new Error('APP_MODE 必须为 demo 或 live。');
const demo = mode === 'demo';
if (!demo && (!env.OPERATOR_USER || env.OPERATOR_USER.includes(':') || !env.OPERATOR_PASSWORD)) {
  throw new Error('正式环境需要有效的 OPERATOR_USER 和 OPERATOR_PASSWORD。');
}
const host = env.HOST || '127.0.0.1';
if (demo && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
  throw new Error('演示模式仅监听本地地址。');
}
const integration = setupIntegrations(env, demo);
const dbFile = env.DB_PATH || fileURLToPath(new URL('./runtime/' + mode + '.sqlite', import.meta.url));
const store = openStore(dbFile, demo);
const pending = new Map();
const allowedStatuses = ['waiting', 'active', 'resolved'];
const publicDir = fileURLToPath(new URL('./public/', import.meta.url));
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/icons.js', ['icons.js', 'text/javascript; charset=utf-8']],
  ...['headphones', 'lamp', 'bottle'].map(name =>
    ['/assets/' + name + '.webp', ['assets/' + name + '.webp', 'image/webp']]),
]);

function json(response, data, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(data));
}

async function body(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HttpError(415, '请使用 application/json。');
  }
  let length = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 32_768) {
      request.resume();
      throw new HttpError(413, '请求内容过长。');
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new HttpError(400, 'JSON 格式有误。');
  }
}

function field(input, key, max, optional = false) {
  const value = input?.[key];
  if (optional && (value === undefined || value === null || value === '')) return '';
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new HttpError(400, '无效字段 ' + key + '。');
  }
  return value.trim();
}

function date(input, key, optional = false) {
  const value = field(input, key, 40, optional);
  if (!value && optional) return '';
  if (!Number.isFinite(Date.parse(value)) || !/(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    throw new HttpError(400, '时间字段需要带时区的 ISO 8601 时间。');
  }
  return new Date(value).toISOString();
}

function normalizeOrder(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, '订单格式有误。');
  }
  if (!Number.isInteger(input.quantity) || input.quantity < 1 ||
      !Number.isFinite(input.amount) || input.amount < 0) {
    throw new HttpError(400, '订单数量或金额格式有误。');
  }
  return {
    id: field(input, 'id', 100),
    at: date(input, 'at'),
    status: field(input, 'status', 40),
    product: field(input, 'product', 120),
    variant: field(input, 'variant', 120, true),
    quantity: input.quantity, amount: input.amount,
    carrier: field(input, 'carrier', 80, true),
    tracking: field(input, 'tracking', 100, true),
    progress: field(input, 'progress', 240, true),
    progressAt: date(input, 'progressAt', true),
  };
}

function requiredRecord(record) {
  if (!record) throw new HttpError(404, '会话不存在。');
  return record;
}

function append(record, message) {
  if (record.messages.some(item => item.id === message.id && item.author === message.author)) {
    return record;
  }
  const incoming = message.author === 'customer';
  const messages = [...record.messages, message].sort((first, second) =>
    Date.parse(first.at) - Date.parse(second.at));
  const isLatest = messages.at(-1) === message;
  return {
    ...record, messages,
    status: incoming ? 'waiting' : isLatest ? 'active' : record.status,
    unread: incoming ? record.unread + 1 : isLatest ? 0 : record.unread,
    updatedAt: new Date(Date.parse(messages.at(-1).at)).toISOString(),
  };
}

async function ingest(platform, request) {
  const input = await body(request);
  const shopId = field(input, 'shopId', 100);
  const externalId = field(input, 'conversationId', 120);
  const id = createHash('sha256').update(JSON.stringify([platform, shopId, externalId])).digest('hex');
  const author = field(input.message, 'author', 12);
  if (!['customer', 'agent'].includes(author)) throw new HttpError(400, '消息发送方无效。');
  const message = {
    id: field(input.message, 'id', 150), author,
    text: field(input.message, 'text', 2000),
    at: date(input.message, 'at'),
  };
  const order = input.order ? normalizeOrder(input.order) : null;
  const original = store.get(id);
  const customer = original || {
    id, platform, shopId, externalId, shop: field(input, 'shop', 80),
    name: field(input, 'customerName', 80), customerId: field(input, 'customerId', 100),
    color: platform === 'pdd' ? 'peach' : 'lilac', status: 'active', unread: 0, messages: [], order: null,
  };
  return store.update(id, current => {
    const record = current || customer;
    const updated = append(record, message);
    const sameOrder = updated.order?.id === order?.id;
    const attachOrder = order && (!updated.order || (!sameOrder && message.at >= record.updatedAt));
    return attachOrder ? { ...updated, order } : updated;
  });
}

async function send(record, request) {
  const input = await body(request);
  const text = field(input, 'text', 2000);
  const clientMessageId = field(input, 'clientMessageId', 100);
  if (!/^[a-z0-9-]+$/i.test(clientMessageId)) throw new HttpError(400, '发送请求编号无效。');
  const current = requiredRecord(store.get(record.id));
  const found = current.messages.find(message => message.requestId === clientMessageId);
  if (found) {
    if (found.text !== text) throw new HttpError(409, '发送内容和原请求不一致。');
    return current;
  }
  const key = current.id + ':' + clientMessageId;
  const existing = pending.get(key);
  if (existing) {
    if (existing.text !== text) throw new HttpError(409, '发送内容和原请求不一致。');
    return existing.promise;
  }

  const promise = (async () => {
    const receipt = await integration.send(current, text, clientMessageId);
    return store.update(current.id, fresh => {
      const echoed = fresh.messages.find(message => message.id === receipt.id && message.author === 'agent');
      if (echoed) {
        return {
          ...fresh,
          messages: fresh.messages.map(message => message === echoed ? { ...message, requestId: clientMessageId } : message),
        };
      }
      return append(fresh, { ...receipt, text, author: 'agent', requestId: clientMessageId });
    });
  })();
  pending.set(key, { text, promise });
  try {
    return await promise;
  } finally {
    pending.delete(key);
  }
}

const snapshot = record => {
  const { messages, externalId, ...overview } = record;
  return { ...overview, latest: messages.at(-1) ?? null };
};

const operatorHeader = demo ? '' : 'Basic ' +
  Buffer.from(env.OPERATOR_USER + ':' + env.OPERATOR_PASSWORD, 'utf8').toString('base64');

const server = createServer(async (request, response) => {
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'same-origin');
  response.setHeader('content-security-policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'self'; base-uri 'self'");
  try {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    const webhook = /^\/api\/webhooks\/(pdd|douyin)$/.exec(path);
    if (request.method === 'POST' && webhook) {
      if (!integration.accepts(webhook[1], request.headers.authorization)) {
        throw new HttpError(401, '回调未授权。');
      }
      const result = await ingest(webhook[1], request);
      return json(response, { conversationId: result.id });
    }

    if (!demo && !secretMatches(request.headers.authorization, operatorHeader)) {
      response.setHeader('www-authenticate', 'Basic realm="Commerce Desk", charset="UTF-8"');
      throw new HttpError(401, '请登录客服工作台。');
    }

    if (request.method === 'GET' && assets.has(path)) {
      const [filename, type] = assets.get(path);
      const buffer = await readFile(resolve(publicDir, filename));
      response.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
      return response.end(buffer);
    }

    if (request.method === 'GET' && path === '/api/workspace') {
      return json(response, { conversations: store.list().map(snapshot), ...integration.status });
    }

    const route = /^\/api\/conversations\/([a-z0-9-]+)(?:\/(read|status|messages|suggestion|order))?$/.exec(path);
    if (route) {
      const [, id, action] = route;
      const record = requiredRecord(store.get(id));
      if (request.method === 'GET' && !action) {
        const suggestion = demo && integration.status.dify === 'demo' && id === 'pdd-chen' && record.messages.length === 3 ?
          { text: demoSuggestion(record), source: 'demo' } : null;
        return json(response, { record, suggestion });
      }
      if (request.method === 'POST' && action === 'suggestion') {
        const input = await body(request);
        if (Object.keys(input).length) throw new HttpError(400, '建议回复由当前会话生成。');
        return json(response, await integration.suggest(record));
      }
      if (request.method === 'POST' && action === 'messages') return json(response, await send(record, request), 201);
      if (request.method === 'POST' && action === 'read') {
        const input = await body(request);
        return json(response, store.update(id, fresh => fresh.messages.at(-1)?.id === input.latestId ?
          { ...fresh, unread: 0 } : fresh));
      }
      if (request.method === 'PATCH' && action === 'status') {
        const input = await body(request);
        if (!allowedStatuses.includes(input.status)) throw new HttpError(400, '无效的会话状态。');
        return json(response, store.update(id, fresh => ({ ...fresh, status: input.status })));
      }
      if (request.method === 'POST' && action === 'order') {
        await body(request);
        if (!record.order) throw new HttpError(404, '当前会话没有关联订单。');
        const updated = await integration.order(record);
        if (updated === record.order) return json(response, record);
        let order;
        try {
          order = normalizeOrder(updated);
          if (order.id !== record.order.id) throw new Error();
        } catch {
          throw new HttpError(502, '平台返回的订单信息与当前会话不匹配。');
        }
        return json(response, store.update(id, fresh => fresh.order?.id === order.id ? { ...fresh, order } : fresh));
      }
    }

    throw new HttpError(404, '找不到该页面或接口。');
  } catch (error) {
    if (response.headersSent) return response.end();
    if (error instanceof HttpError) return json(response, { error: error.message }, error.status);
    console.error(error);
    return json(response, { error: '工作台服务暂不可用。' }, 500);
  }
});

server.listen(Number(env.PORT || 8788), host, () => {
  const { address, port, family } = server.address();
  console.log('商桥客服工作台 http://' + (family === 'IPv6' ? '[' + address + ']' : address) + ':' + port);
});
