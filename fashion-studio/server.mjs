import { createServer } from 'node:http';
import { lstat, readFile, readdir, realpath, rename } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const appPath = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.FASHION_STUDIO_PORT ?? 4387);
const host = '127.0.0.1';
const sessionLimit = 24;
const sessions = new Map();
const activeFolders = new Set();
const staticFiles = new Set([
  'index.html', 'studio.css', 'studio.mjs', 'scene.mjs', 'render.mjs', 'raster.mjs', 'psd.mjs', 'listing.mjs',
  'assets/model-head.glb', 'assets/model-head-color.jpg',
]);
const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.glb': 'model/gltf-binary', '.jpg': 'image/jpeg' };
const allowedImage = /\.(psd|jpg|jpeg|png)$/i;
const sortByName = (a, b) => a.localeCompare(b, 'zh-CN', { numeric: true });
const fold = name => process.platform === 'win32' ? name.toLocaleLowerCase('en-US') : name;
const validName = name => typeof name === 'string' && name.length > 0 && name.length < 220 && name === name.trim() &&
  !/[\\/:*?"<>|\p{Cc}]/u.test(name) && !/[. ]$/.test(name) && !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(name);

function response(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('请求内容过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function scan(folder) {
  const children = await readdir(folder, { withFileTypes: true });
  const products = [];
  for (const child of children.filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).sort((a,b)=>sortByName(a.name,b.name))) {
    const entries = await readdir(join(folder, child.name), { withFileTypes: true });
    const files = entries.filter(entry => entry.isFile() && allowedImage.test(entry.name)).map(entry => entry.name).sort(sortByName);
    products.push({ name: child.name, imageCount: files.length, files });
  }
  return { folder, products };
}

function register(result) {
  const token = randomUUID();
  if (sessions.size >= sessionLimit) sessions.delete(sessions.keys().next().value);
  sessions.set(token, { folder: result.folder, names: new Set(result.products.map(item => item.name)) });
  return { token, ...result };
}

async function list(body) {
  if (typeof body.folder !== 'string' || !isAbsolute(body.folder)) throw new Error('请输入商品父目录的完整路径');
  let folder;
  try { folder = await realpath(body.folder); }
  catch { throw new Error('找不到目录，请检查路径和访问权限'); }
  return register(await scan(folder));
}

async function batchRename(body) {
  const session = sessions.get(body.token);
  if (!session) throw new Error('请重新读取商品目录');
  const { folder, names } = session;
  const mappings = body.mappings;
  if (!Array.isArray(mappings) || !mappings.length || mappings.length > names.size) throw new Error('SKC 对照表为空或无效');
  if (activeFolders.has(folder)) throw new Error('商品目录正在更新');
  activeFolders.add(folder);
  try {
    if (await realpath(folder) !== folder) throw new Error('商品父目录已移动，请重新读取');
    const entries = await readdir(folder, { withFileTypes: true });
    const current = new Map(entries.map(entry => [fold(entry.name), entry]));
    const sources = new Set(), targets = new Set();
    for (const item of mappings) {
      if (!item || !validName(item.name) || !validName(item.skc) || !names.has(item.name) || item.name === item.skc) throw new Error('文件夹名称或 SKC 无效');
      const source = fold(item.name), target = fold(item.skc);
      const entry = current.get(source);
      if (!entry?.isDirectory() || entry.isSymbolicLink() || entry.name !== item.name) throw new Error('原文件夹已移动或删除，请重新读取：' + item.name);
      if (sources.has(source) || targets.has(target)) throw new Error('存在重复的原文件夹或 SKC');
      sources.add(source);
      targets.add(target);
    }
    for (const target of targets) {
      if (current.has(target) && !sources.has(target)) throw new Error('已有同名文件或文件夹：' + current.get(target).name);
    }
    const staged = [];
    const finalized = [];
    try {
      for (const { name, skc } of mappings) {
        const source = join(folder, name);
        const tmp = join(folder, '.fashion-rename-' + randomUUID());
        const destination = join(folder, skc);
        if (!(await lstat(source)).isDirectory() || dirname(await realpath(source)) !== folder) throw new Error('商品文件夹已变化：' + name);
        await rename(source, tmp);
        staged.push({ source, tmp, destination });
      }
      for (const item of staged) {
        try {
          await lstat(item.destination);
          throw new Error('目标名称已被占用：' + basename(item.destination));
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        await rename(item.tmp, item.destination);
        finalized.push(item);
      }
    } catch (error) {
      const failed = [];
      for (const { tmp, destination } of finalized.reverse()) {
        try { await rename(destination, tmp); } catch { failed.push(destination); }
      }
      for (const { tmp, source } of staged.reverse()) {
        try {
          try { await lstat(source); throw new Error('原路径已被占用'); }
          catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
          await rename(tmp, source);
        } catch { failed.push(tmp); }
      }
      if (failed.length) throw new Error('改名失败，有目录需要检查：' + failed.join('、'));
      throw error;
    }
    sessions.delete(body.token);
    return register(await scan(folder));
  } finally {
    activeFolders.delete(folder);
  }
}

const server = createServer(async (req, res) => {
  try {
    if (req.headers.host !== host + ':' + port) return response(res, 403, { error: '请通过工作台显示的本地地址访问' });
    const pathname = new URL(req.url, 'http://' + req.headers.host).pathname;
    if (pathname.startsWith('/api/')) {
      if (req.method !== 'POST' || req.headers.origin !== 'http://' + req.headers.host || req.headers['x-fashion-studio'] !== 'local' ||
        req.headers['content-type'] !== 'application/json') return response(res, 403, { error: '请在本地工作台发起操作' });
      const body = await readBody(req);
      if (!body || typeof body !== 'object') throw new Error('请求格式无效');
      if (pathname === '/api/scan') return response(res, 200, await list(body));
      if (pathname === '/api/rename') return response(res, 200, await batchRename(body));
      return response(res, 404, { error: '找不到此操作' });
    }
    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!staticFiles.has(name)) return response(res, 404, { error: '文件不存在' });
    const file = await readFile(join(appPath, name));
    res.writeHead(200, {
      'Content-Type': mime[extname(name)], 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; form-action 'none'; frame-ancestors 'none'",
    });
    res.end(file);
  } catch (error) {
    response(res, 400, { error: error.message || '无法完成操作' });
  }
});

server.listen(port, host, () => process.stdout.write('服装商品工作台 http://' + host + ':' + port + '\n'));
