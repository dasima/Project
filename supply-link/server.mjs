import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, mkdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { categories, demoProducts, regions, units } from './catalog.mjs';
import { matchProducts } from './match.mjs';

const dataDirectory = new URL('../runtime/supply-link/', import.meta.url);
await mkdir(dataDirectory, { recursive: true });
const db = new DatabaseSync(process.env.SUPPLY_LINK_DATABASE || new URL('market.sqlite', dataDirectory));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 3000;
  CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY, owner TEXT, body TEXT NOT NULL, image BLOB, mime TEXT,
    active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS products_owner ON products (owner, updated_at DESC);
  CREATE TABLE IF NOT EXISTS demands (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS demands_owner ON demands (owner, created_at DESC);
`);
const seed = db.prepare('INSERT OR IGNORE INTO products (id, body, created_at, updated_at) VALUES (?, ?, ?, ?)');
for (const product of demoProducts) seed.run(product.id, JSON.stringify(product), product.createdAt, product.createdAt);

const publicProducts = db.prepare('SELECT id, body, active, created_at, updated_at FROM products WHERE active = 1 ORDER BY created_at DESC, id');
const myProducts = db.prepare('SELECT id, body, active, created_at, updated_at FROM products WHERE owner = ? ORDER BY updated_at DESC, id');
const ownProduct = db.prepare('SELECT body, active FROM products WHERE id = ? AND owner = ?');
const productById = db.prepare('SELECT id, body, active, created_at, updated_at FROM products WHERE id = ?');
const imageById = db.prepare('SELECT owner, active, image, mime FROM products WHERE id = ?');
const myDemands = db.prepare('SELECT id, body, created_at FROM demands WHERE owner = ? ORDER BY created_at DESC, id');
const routes = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ...demoProducts.map(product => [product.image, [product.image.slice(1), 'image/webp']]),
  ['/media/hero.webp', ['media/hero.webp', 'image/webp']],
]);

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function workspace(req, res) {
  let token = /(?:^|;\s*)supply_link=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
  if (!token) {
    token = randomBytes(32).toString('hex');
    res.setHeader('Set-Cookie', `supply_link=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`);
  }
  return createHash('sha256').update(token).digest('hex');
}

function send(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

async function readJson(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw new RequestError(415, '请使用 JSON 提交数据。');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= 2_850_000) chunks.push(chunk);
  }
  if (size > 2_850_000) throw new RequestError(413, '图片不能超过 2 MB。');
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && !Array.isArray(body) && typeof body === 'object') return body;
  } catch { /* A single message covers invalid JSON and non-object bodies. */ }
  throw new RequestError(400, '提交的数据格式有误。');
}

function string(value, label, max, min = 1) {
  const cleaned = typeof value === 'string' ? value.trim() : '';
  if (cleaned.length < min || cleaned.length > max) throw new RequestError(400, `${label}需为 ${min}–${max} 个字符。`);
  return cleaned;
}

function choice(value, choices, label) {
  if (!choices.includes(value)) throw new RequestError(400, `请选择有效的${label}。`);
  return value;
}

function numeric(value, label, min, max, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new RequestError(400, `${label}需为 ${min}–${max} 之间的${integer ? '整数' : '数字'}。`);
  }
  return value;
}

function productInput(value) {
  if (!Array.isArray(value.tags) || value.tags.length > 5) throw new RequestError(400, '最多输入 5 个产品标签。');
  return {
    name: string(value.name, '产品名称', 70),
    category: choice(value.category, categories, '产品品类'),
    supplier: string(value.supplier, '供应商', 60),
    region: choice(value.region, regions, '地区'),
    city: string(value.city, '城市', 24),
    price: numeric(value.price, '单价', 0.01, 100_000_000),
    unit: choice(value.unit, units, '计价单位'),
    minOrder: numeric(value.minOrder, '起订量', 1, 100_000_000, true),
    description: string(value.description, '产品描述', 1000),
    tags: [...new Set(value.tags.map(tag => string(tag, '标签', 16)))],
  };
}

function imageInput(value) {
  const parsed = typeof value === 'string' && /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!parsed) throw new RequestError(400, '请选择 JPG、PNG 或 WebP 图片。');
  const [, mime, encoded] = parsed;
  const bytes = Buffer.from(encoded, 'base64');
  const valid = {
    'image/jpeg': () => bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])),
    'image/png': () => bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    'image/webp': () => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP',
  };
  if (bytes.length > 2_000_000 || !valid[mime]()) throw new RequestError(400, '请选择 2 MB 以内的有效图片。');
  return { bytes, mime };
}

function record(row) {
  return { ...JSON.parse(row.body), id: row.id, active: row.active === undefined ? undefined : Boolean(row.active), createdAt: row.created_at, updatedAt: row.updated_at };
}

function listProducts() {
  return publicProducts.all().map(record);
}

async function api(req, res, path) {
  const method = req.method;
  if (!['GET', 'HEAD'].includes(method) && ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) throw new RequestError(403, '请在平台页面内提交。');
  const owner = workspace(req, res);
  if (method === 'GET' && path === '/api/market') return send(res, 200, { products: listProducts(), categories, regions, units });
  if (method === 'GET' && path === '/api/workspace') {
    return send(res, 200, { products: myProducts.all(owner).map(record), demands: myDemands.all(owner).map(record) });
  }
  if (method === 'POST' && path === '/api/matches') {
    const value = await readJson(req);
    return send(res, 200, await matchProducts(string(value.description, '采购需求', 1200, 2), listProducts()));
  }
  if (method === 'POST' && path === '/api/demands') {
    const value = await readJson(req);
    const demand = { title: string(value.title, '需求名称', 70), description: string(value.description, '需求详情', 1200, 2) };
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    db.prepare('INSERT INTO demands (id, owner, body, created_at) VALUES (?, ?, ?, ?)').run(id, owner, JSON.stringify(demand), createdAt);
    return send(res, 201, { ...demand, id, createdAt });
  }
  if (method === 'POST' && path === '/api/products') {
    const value = await readJson(req);
    const product = productInput(value);
    const id = randomUUID();
    const now = new Date().toISOString();
    const image = value.image ? imageInput(value.image) : null;
    if (image) product.image = `/api/products/${id}/image`;
    db.prepare('INSERT INTO products (id, owner, body, image, mime, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, owner, JSON.stringify(product), image?.bytes ?? null, image?.mime ?? null, now, now);
    return send(res, 201, record(productById.get(id)));
  }
  const imageRoute = /^\/api\/products\/([a-z\d-]+)\/image$/.exec(path);
  if (method === 'GET' && imageRoute) {
    const item = imageById.get(imageRoute[1]);
    if (!item?.image || (!item.active && item.owner !== owner)) throw new RequestError(404, '图片不存在。');
    res.writeHead(200, { 'Content-Type': item.mime, 'Cache-Control': 'no-store' });
    return res.end(item.image);
  }
  const edit = /^\/api\/products\/([a-z\d-]+)$/.exec(path);
  if (edit && ['PUT', 'PATCH'].includes(method)) {
    const id = edit[1];
    if (!ownProduct.get(id, owner)) throw new RequestError(404, '未找到可管理的产品。');
    const value = await readJson(req);
    const now = new Date().toISOString();
    if (method === 'PATCH') {
      if (typeof value.active !== 'boolean') throw new RequestError(400, '请选择上下架状态。');
      db.prepare('UPDATE products SET active = ?, updated_at = ? WHERE id = ? AND owner = ?').run(Number(value.active), now, id, owner);
    } else {
      const product = productInput(value);
      const current = ownProduct.get(id, owner);
      const image = value.image ? imageInput(value.image) : null;
      product.image = image ? `/api/products/${id}/image` : JSON.parse(current.body).image;
      db.prepare('UPDATE products SET body = ?, image = coalesce(?, image), mime = coalesce(?, mime), updated_at = ? WHERE id = ? AND owner = ?')
        .run(JSON.stringify(product), image?.bytes ?? null, image?.mime ?? null, now, id, owner);
    }
    return send(res, 200, record(productById.get(id)));
  }
  throw new RequestError(404, '请求的内容不存在。');
}

const server = createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'self'; base-uri 'none'");
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path.startsWith('/api/')) return await api(req, res, path);
    const route = routes.get(path);
    if (!route || !['GET', 'HEAD'].includes(req.method)) throw new RequestError(404, '页面不存在。');
    const [filename, contentType] = route;
    const bytes = await readFile(new URL(filename, import.meta.url));
    if (path === '/') workspace(req, res);
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : bytes);
  } catch (error) {
    if (!(error instanceof RequestError) && error.code !== 'ENOENT') console.error(error);
    send(res, error.status ?? (error.code === 'ENOENT' ? 404 : 500), { error: error.status ? error.message : error.code === 'ENOENT' ? '文件不存在。' : '服务暂不可用，请稍后再试。' });
  }
});

const port = Number(process.env.SUPPLY_LINK_PORT || 4173);
server.listen(port, '127.0.0.1', () => console.log(`供需桥已启动 http://127.0.0.1:${server.address().port}`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => db.close()));
