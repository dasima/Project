import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { all, get, run, credits, now, passwordHash, verifyPassword, session, sessionUser, removeSession, showJob, showUser, storage, transaction } from './store.mjs';
import { capabilities, integration, httpUrl, isDirectVideo, startRemote, checkRemote, validMedia } from './providers.mjs';
import { tools, models, plans, platforms } from './public/catalog.js';

const env = process.env;
const production = env.NODE_ENV === 'production';
const demoAllowed = !production && env.DEMO_MODE !== '0';
const root = fileURLToPath(new URL('./public', import.meta.url));
const mediaTypes = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.png': 'image/png', '.gif': 'image/gif', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.aac': 'audio/aac' };
const staticTypes = { ...mediaTypes, '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const maxMedia = 150 * 1024 * 1024;
const userCookie = 'frame_session';
const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const headers = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: https: http:; font-src 'self'; media-src 'self' blob: https: http:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const line = (value, max = 120) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const error = (status, message) => Object.assign(new Error(message), { status });
const json = (res, code, value) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
};
async function body(req) {
  let chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw error(413, '请求内容过大');
    chunks.push(chunk);
  }
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
    return input;
  } catch { throw error(400, '请求格式错误'); }
}
function cookie(res, value) {
  res.setHeader('Set-Cookie', `${userCookie}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${value ? 604800 : 0}${production ? '; Secure' : ''}`);
}
const tokenFrom = req => req.headers.cookie?.match(/(?:^|;\s*)frame_session=([\w-]+)/)?.[1];
const ownerJobs = id => all('SELECT * FROM jobs WHERE user_id = ? ORDER BY created DESC LIMIT 200', id).map(showJob);
const assetFor = (id, owner) => get('SELECT id, name, mime, size, created FROM assets WHERE id = ? AND user_id = ?', line(id), owner);
const assetPath = id => join(storage, 'media', id);

const authenticationAttempts = new Map();
function authLimit(req) {
  const ip = req.socket.remoteAddress;
  const time = Date.now();
  const entry = authenticationAttempts.get(ip);
  if (!entry || entry.until < time) {
    for (const [key, value] of authenticationAttempts) if (value.until < time) authenticationAttempts.delete(key);
    authenticationAttempts.set(ip, { until: time + 60000, count: 1 });
    return;
  }
  if (++entry.count > 12) throw error(429, '尝试次数过多，请稍后再试');
}

function registerUser(input, demo) {
  const id = randomUUID();
  const email = demo ? `${id}@demo.invalid` : line(input.email, 254).toLowerCase();
  const password = typeof input.password === 'string' ? input.password : '';
  const name = demo ? '体验用户' : line(input.name, 36) || email.split('@')[0];
  if (!demo && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8 || password.length > 128)) throw error(400, '请输入有效的邮箱和 8–128 位密码');
  const role = !demo && email === env.ADMIN_EMAIL?.toLowerCase() && env.ADMIN_SETUP_CODE && input.adminCode === env.ADMIN_SETUP_CODE ? 'admin' : 'member';
  const balance = demo ? 1280 : 0;
  const passwordDigest = demo ? null : passwordHash(password);
  transaction(() => {
    if (get('SELECT id FROM users WHERE email = ?', email)) throw error(409, '该邮箱已注册');
    if (email === env.ADMIN_EMAIL?.toLowerCase() && role !== 'admin') throw error(403, '需要管理员初始化验证码');
    run('INSERT INTO users(id,email,name,password,credits,plan,role) VALUES (?,?,?,?,0,?,?)', id, email, name, passwordDigest, demo ? 'demo' : '', role);
    if (balance) credits(id, balance, '体验算力');
  });
  return get('SELECT * FROM users WHERE id = ?', id);
}

async function upload(req, res, url, user) {
  const name = line(url.searchParams.get('name'), 150).replace(/[\r\n]/g, '');
  const mime = mediaTypes[extname(name).toLowerCase()];
  if (!mime) throw error(415, '请选择支持的图片、视频或音频格式');
  if (Number(req.headers['content-length']) > maxMedia) throw error(413, '单个文件上限为 150 MB');
  const id = randomUUID();
  let size = 0;
  try {
    await pipeline(req, new Transform({ transform(chunk, encoding, callback) {
      size += chunk.length;
      callback(size > maxMedia ? error(413, '单个文件上限为 150 MB') : null, chunk);
    } }), createWriteStream(assetPath(id), { flags: 'wx' }));
    if (!size) throw error(400, '文件为空');
    run('INSERT INTO assets VALUES(?,?,?,?,?,?)', id, user.id, name, mime, size, now());
  } catch (failure) {
    await rm(assetPath(id), { force: true });
    throw failure;
  }
  json(res, 201, assetFor(id, user.id));
}

function sendFile(req, res, path, mime, cache = 'no-store') {
  let size;
  try { const stat = statSync(path); if (stat.isFile()) size = stat.size; } catch { /* absent file */ }
  if (size === undefined) throw error(404, '文件不存在');
  const values = { 'Content-Type': mime, 'Content-Length': size, 'Cache-Control': cache, 'Accept-Ranges': 'bytes' };
  let start = 0;
  let end = size - 1;
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
      if (match[1] && match[2]) end = Math.min(end, Number(match[2]));
    }
    if (!match || start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    values['Content-Range'] = `bytes ${start}-${end}/${size}`;
    values['Content-Length'] = end - start + 1;
  }
  res.writeHead(range ? 206 : 200, values);
  if (req.method === 'HEAD' || !size) res.end();
  else createReadStream(path, { start, end }).on('error', () => res.destroy()).pipe(res);
}

function getSource(input, user) {
  const asset = assetFor(input.sourceId, user.id);
  if (asset?.mime.startsWith('video/')) return { title: asset.name, assetId: asset.id };
  const job = showJob(get('SELECT * FROM jobs WHERE id = ? AND user_id = ? AND status = ?', line(input.sourceId), user.id, 'completed'));
  if (!job || (!httpUrl(job.result?.videoUrl) && !(job.demo && /^\/media\/[a-z]+\.webm$/.test(job.result?.videoUrl)))) throw error(400, '请选择一个可发布的视频');
  return { title: job.title, videoUrl: job.result.videoUrl, demo: Boolean(job.demo) };
}

function jobInput(kind, input, user) {
  const prompt = line(input.prompt, 6000);
  const ids = Array.isArray(input.assets) ? [...new Set(input.assets)].slice(0, 12) : [];
  const assets = ids.map(id => assetFor(id, user.id));
  if (assets.some(asset => !asset)) throw error(400, '部分素材不存在或已删除');
  const model = line(input.model) || 'seed-2-fast';
  if (!Object.hasOwn(models, model)) throw error(400, '请选择有效的模型');
  const ratio = ['9:16', '16:9', '1:1'].includes(input.ratio) ? input.ratio : '9:16';
  const long = kind === 'director' || kind === 'script';
  const lengths = long ? [180, 240, 300] : [5, 8, 10, 12];
  const duration = lengths.includes(Number(input.duration)) ? Number(input.duration) : lengths[0];
  const sourceText = line(input.url, 2000);
  const URLMatch = sourceText.match(/https?:\/\/[^\s，。；！）]+/);
  const url = httpUrl(URLMatch?.[0]);
  if (['original', 'remake', 'director', 'script', 'imagine'].includes(kind) && !prompt) throw error(400, '请先填写创作需求');
  if (kind === 'resolve' && !url) throw error(400, '请输入有效的视频分享链接');
  if (kind === 'remake' && !url && !assets.some(asset => asset.mime.startsWith('video/'))) throw error(400, '请填写分享链接或上传参考视频');
  if (kind === 'describe' && !assets[0]?.mime.startsWith('image/')) throw error(400, '请上传图片');
  if (kind === 'avatar' && (!assets.some(asset => /^image\/|^video\//.test(asset.mime)) || (!prompt && !assets.some(asset => asset.mime.startsWith('audio/'))))) throw error(400, '请上传人物素材，并填写文案或上传录音');
  const output = { prompt, assets, model, ratio, duration, url };
  if (kind === 'remake') {
    const resolved = showJob(get("SELECT * FROM jobs WHERE id = ? AND user_id = ? AND kind = 'resolve' AND status = 'completed'", line(input.resolvedId), user.id));
    output.referenceUrl = resolved?.input.url === url ? httpUrl(resolved.result?.videoUrl) : isDirectVideo(url) ? url : '';
  }
  if (kind === 'package' || kind === 'publish') output.source = getSource(input, user);
  if (kind === 'publish') {
    output.title = line(input.title);
    output.topics = line(input.topics, 300).split(/[ #，,]+/).filter(Boolean).slice(0, 12);
    output.cover = assetFor(input.coverId, user.id) || undefined;
    output.coverUrl = httpUrl(input.coverUrl);
    output.platforms = Array.isArray(input.platforms) ? [...new Set(input.platforms)].filter(platform => Object.hasOwn(platforms, platform)) : [];
    if (!output.title || !output.platforms.length) throw error(400, '请填写标题并选择发布平台');
    if (output.source.demo) throw error(400, '请使用正式生成或上传的视频发布');
  }
  return output;
}

const jobNames = { ...Object.fromEntries(Object.entries(tools).map(([id, tool]) => [id, tool.name])), script: '导演脚本', resolve: '视频链接解析', package: '发布素材', publish: '多平台发布' };

function demoResult(job, input) {
  const idea = input.prompt || input.source?.title || job.title;
  const script = `主题｜${idea}\n开场｜用一个能立即看懂的画面建立情境。\n发展｜交替使用环境镜头与主体特写，交代关键动作。\n转折｜通过构图和节奏变化突出核心信息。\n收束｜回到开场元素，留出字幕和行动提示的位置。`;
  if (job.kind === 'script') return { script };
  if (job.kind === 'describe') return { text: `图片已上传 · ${input.assets[0].name}\n此处为文案示例。接通模型后，会根据实际画面提取主体、场景和风格。` };
  if (job.kind === 'imagine') return { imageUrl: '/media/desert.webp' };
  if (job.kind === 'package') return { title: input.source.title, topics: ['视频创作', '灵感记录'], imageUrl: '/media/coast.webp' };
  const art = tools[job.kind].art;
  return { script: ['director', 'original'].includes(job.kind) ? script : undefined, videoUrl: `/media/${art}.webm`, imageUrl: `/media/${art}.webp` };
}

let processing = false;
async function work() {
  if (processing) return;
  processing = true;
  try {
    const active = all("SELECT * FROM jobs WHERE status IN ('queued','running') ORDER BY created LIMIT 20");
    await Promise.all(active.map(async job => {
      try {
        const input = JSON.parse(job.input);
        const provider = job.provider || integration(job.kind, input);
        run("UPDATE jobs SET status = 'running' WHERE id = ?", job.id);
        const outcome = job.demo ? { result: demoResult(job, input) } : job.remote_id ? await checkRemote(job, provider) : await startRemote(job, input, provider);
        if (outcome.remoteId) {
          run('UPDATE jobs SET remote_id = ?, attempts = 0, result = COALESCE(?, result) WHERE id = ?', outcome.remoteId, outcome.result ? JSON.stringify(outcome.result) : null, job.id);
        } else {
          run("UPDATE jobs SET status = 'completed', result = ? WHERE id = ?", JSON.stringify(outcome.result), job.id);
        }
      } catch (failure) {
        if (failure.retryable && job.attempts < 3) {
          run('UPDATE jobs SET attempts = attempts + 1 WHERE id = ?', job.id);
          return;
        }
        transaction(() => {
          const updated = run("UPDATE jobs SET status = 'failed', error = ? WHERE id = ? AND status IN ('queued','running')", line(failure.message, 240) || '任务执行失败', job.id);
          if (job.cost && updated.changes) credits(job.user_id, job.cost, `任务返还 · ${job.title}`);
        });
      }
    }));
  } finally { processing = false; }
}
const jobsTimer = setInterval(() => work().catch(console.error), 1800);
jobsTimer.unref();

function enqueue(input, user) {
  const kind = line(input.kind);
  if (!Object.hasOwn(jobNames, kind) || ['mix', 'editor'].includes(kind)) throw error(400, '此类任务请在工作台执行');
  const id = idPattern.test(line(input.requestId)) ? input.requestId : randomUUID();
  return transaction(() => {
    const existing = get('SELECT * FROM jobs WHERE id = ? AND user_id = ?', id, user.id);
    if (existing) return showJob(existing);
    const payload = jobInput(kind, input, user);
    const candidate = integration(kind, payload);
    const provider = !user.demo || candidate === 'local' ? candidate : '';
    const demo = !provider && user.demo && !['resolve', 'publish'].includes(kind);
    if (!provider && !demo) throw error(503, `${jobNames[kind]}接口待配置，请联系管理员`);
    const title = line(input.title) || line(payload.prompt, 32) || jobNames[kind];
    const cost = tools[kind]?.cost || 0;
    if (cost && !user.demo && !(user.plan === 'studio' || (user.plan === 'creator' && Date.parse(user.expires) > Date.now()))) throw error(403, '请先开通或续订创作套餐');
    if (cost) credits(user.id, -cost, `${jobNames[kind]} · ${title}`);
    run('INSERT INTO jobs(id,user_id,kind,title,input,status,cost,created,demo,provider) VALUES (?,?,?,?,?,?,?,?,?,?)', id, user.id, kind, title, JSON.stringify(payload), 'queued', cost, now(), Number(demo), provider);
    return showJob(get('SELECT * FROM jobs WHERE id = ?', id));
  });
}

function settle(id) {
  return transaction(() => {
    const order = get('SELECT * FROM orders WHERE id = ?', id);
    if (!order) throw error(404, '订单不存在');
    if (order.status !== 'pending') return order;
    const user = get('SELECT * FROM users WHERE id = ?', order.user_id);
    const paid = now();
    run("UPDATE orders SET status = 'paid', paid = ? WHERE id = ?", paid, id);
    const permanent = order.plan === 'studio' || user.plan === 'studio';
    const expiry = permanent ? null : new Date(Math.max(Date.now(), Date.parse(user.expires) || 0) + order.days * 86400000).toISOString();
    run('UPDATE users SET plan = ?, expires = ? WHERE id = ?', permanent ? 'studio' : order.plan, expiry, user.id);
    credits(user.id, order.credits, `订单充值 · ${plans[order.plan].name}`);
    return get('SELECT * FROM orders WHERE id = ?', id);
  });
}

async function routes(req, res) {
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  const url = new URL(req.url, 'http://localhost');
  const path = decodeURIComponent(url.pathname);
  const method = req.method;
  const match = /^\/media\/([a-f0-9-]{36})$/i.exec(path);
  const token = tokenFrom(req);
  const user = sessionUser(token);
  if (match && ['GET', 'HEAD'].includes(method)) {
    const id = match[1];
    const asset = validMedia(id, url.searchParams.get('expires'), url.searchParams.get('signature')) ? get('SELECT * FROM assets WHERE id = ?', id) : user && assetFor(id, user.id);
    if (!asset) throw error(404, '素材不存在');
    return sendFile(req, res, assetPath(id), asset.mime);
  }
  if (!path.startsWith('/api/')) {
    if (!['GET', 'HEAD'].includes(method)) throw error(405, '请求方法无效');
    const file = resolve(root, `.${path === '/' ? '/index.html' : path}`);
    const mime = staticTypes[extname(file)];
    if (!file.startsWith(root + sep) || !mime) throw error(404, '页面不存在');
    return sendFile(req, res, file, mime, path.startsWith('/media/') ? 'public, max-age=86400' : 'no-cache');
  }
  if (method !== 'GET' && req.headers.origin && req.headers.origin !== (env.WEB_ORIGIN || `${production ? 'https' : 'http'}://${req.headers.host}`)) throw error(403, '请求来源校验失败');
  if (path === '/api/session' && method === 'GET') return json(res, 200, { user: user ? showUser(user) : null, demoAllowed, capabilities: capabilities() });
  if (path === '/api/logout' && method === 'POST') {
    removeSession(token); cookie(res, ''); return json(res, 200, {});
  }
  if (['/api/demo', '/api/register', '/api/login'].includes(path) && method === 'POST') {
    authLimit(req);
    if (path === '/api/demo' && !demoAllowed) throw error(404, '体验模式已关闭');
    const input = await body(req);
    let account;
    if (path === '/api/login') {
      account = get('SELECT * FROM users WHERE email = ? AND password IS NOT NULL', line(input.email, 254).toLowerCase());
      const password = typeof input.password === 'string' ? input.password.slice(0, 129) : '';
      if (!verifyPassword(password, account?.password)) throw error(401, '邮箱或密码不正确');
    } else account = registerUser(input, path === '/api/demo');
    cookie(res, session(account.id));
    return json(res, 200, { user: showUser(account) });
  }
  if (!user) throw error(401, '请先登录工作台');
  const account = showUser(user);
  if (path === '/api/dashboard' && method === 'GET') return json(res, 200, { user: account, jobs: ownerJobs(user.id), assets: all('SELECT id,name,mime,size,created FROM assets WHERE user_id = ? ORDER BY created DESC LIMIT 500', user.id) });
  if (method === 'POST' && path === '/api/assets') return upload(req, res, url, user);
  if (method === 'DELETE' && path.startsWith('/api/assets/')) {
    const id = path.split('/').at(-1);
    if (!assetFor(id, user.id)) throw error(404, '素材不存在');
    const active = all("SELECT input FROM jobs WHERE user_id = ? AND status IN ('queued','running')", user.id);
    if (active.some(job => job.input.includes(id))) throw error(409, '素材正在被任务使用');
    run('DELETE FROM assets WHERE id = ? AND user_id = ?', id, user.id);
    await rm(assetPath(id), { force: true });
    return json(res, 200, {});
  }
  if (path === '/api/jobs' && method === 'POST') return json(res, 202, enqueue(await body(req), account));
  if (path === '/api/credits' && method === 'GET') return json(res, 200, all('SELECT * FROM ledger WHERE user_id = ? ORDER BY created DESC LIMIT 200', user.id));
  if (path === '/api/orders' && method === 'GET') return json(res, 200, all('SELECT * FROM orders WHERE user_id = ? ORDER BY created DESC LIMIT 100', user.id));
  if (path === '/api/orders' && method === 'POST') {
    const input = await body(req);
    if (!Object.hasOwn(plans, input.plan)) throw error(400, '请选择有效的套餐');
    const { amount, credits: quota, days } = plans[input.plan];
    const id = randomUUID();
    run("INSERT INTO orders(id,user_id,plan,amount,credits,days,status,created) VALUES (?,?,?,?,?,?,'pending',?)", id, user.id, input.plan, amount, quota, days, now());
    return json(res, 201, get('SELECT * FROM orders WHERE id = ?', id));
  }
  if (path.startsWith('/api/admin/')) {
    if (user.role !== 'admin') throw error(403, '此操作需要管理员权限');
    if (path === '/api/admin/overview' && method === 'GET') return json(res, 200, {
      users: all('SELECT id,email,name,credits,plan,expires,role FROM users WHERE password IS NOT NULL ORDER BY rowid DESC LIMIT 300'),
      orders: all('SELECT o.*,u.email FROM orders o JOIN users u ON o.user_id = u.id WHERE u.password IS NOT NULL ORDER BY o.created DESC LIMIT 300'),
    });
    if (path === '/api/admin/settle' && method === 'POST') return json(res, 200, settle(line((await body(req)).id)));
  }
  throw error(404, '接口不存在');
}

const server = createServer((req, res) => routes(req, res).catch(failure => {
  if (!failure.status && !(failure instanceof URIError)) console.error(failure);
  if (!res.headersSent && !res.destroyed) json(res, failure.status || (failure instanceof URIError ? 400 : 500), { error: failure.status ? failure.message : '服务暂时不可用' });
}));
server.listen(Number(env.PORT || 4317), env.HOST || '127.0.0.1', () => {
  const { address, port } = server.address();
  console.log(`帧序工作室 · http://${address}:${port}`);
});
