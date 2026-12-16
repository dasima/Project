import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openAuction } from './auction.mjs';
import { ApiError, check } from './bidding.mjs';

const web = fileURLToPath(new URL('../web',import.meta.url));
const types = {
  '.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8',
  '.mjs':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.jpg':'image/jpeg','.jpeg':'image/jpeg',
  '.png':'image/png','.webp':'image/webp','.mp4':'video/mp4','.ico':'image/x-icon','.woff2':'font/woff2',
  '.pdf':'application/pdf','.json':'application/json; charset=utf-8'
};
function json(res,status,data) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify(data));
}
async function readBody(req) {
  check(/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''),'请发送 JSON',415);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    check(bytes <= 1600000,'请求内容过大',413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw new ApiError('JSON 格式错误'); }
}
function serve(req,res,url) {
  check(['GET','HEAD'].includes(req.method),'方法不支持',405);
  let path;
  try { path = decodeURIComponent(url.pathname); } catch { throw new ApiError('无效路径'); }
  if (path === '/admin') { res.writeHead(302,{Location:'/admin/'}); return res.end(); }
  if (path.endsWith('/')) path += 'index.html';
  const file = resolve(web,'.'+path);
  const mime = types[extname(file).toLowerCase()];
  check(file.startsWith(web+sep) && !/[\\:\0]/.test(path) && mime,'页面不存在',404);
  const stat = statSync(file,{throwIfNoEntry:false});
  check(stat?.isFile(),'文件不存在',404);
  const headers = {'Content-Type':mime,'Content-Length':stat.size,'Accept-Ranges':'bytes','Cache-Control':'no-cache'};
  const range = req.headers.range;
  const opts = {};
  if (range) {
    const parts = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!parts || (!parts[1] && !parts[2])) throw new ApiError('无效的文件范围',416);
    opts.start = parts[1] ? Number(parts[1]) : Math.max(0,stat.size-Number(parts[2]));
    opts.end = parts[1] && parts[2] ? Math.min(stat.size-1,Number(parts[2])) : stat.size-1;
    check(opts.start <= opts.end,'无效的文件范围',416);
    headers['Content-Length'] = opts.end-opts.start+1;
    headers['Content-Range'] = `bytes ${opts.start}-${opts.end}/${stat.size}`;
  }
  res.writeHead(range ? 206 : 200,headers);
  if (req.method === 'HEAD') return res.end();
  const stream = createReadStream(file,opts);
  stream.on('error',()=>res.destroy());
  res.on('close',()=>stream.destroy());
  stream.pipe(res);
}

export async function startServer({port=Number(process.env.PORT ?? 8796),demo=process.env.NODE_ENV!=='production',
  filename=process.env.SUYE_DB || fileURLToPath(new URL(demo?'../data/auction.sqlite':'../data/production.sqlite',import.meta.url)),
  redisUrl=process.env.REDIS_URL || '',clock=Date.now}={}) {
  const app = openAuction({filename,clock,demo,redisUrl});
  const server = createServer(async (req,res) => {
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    try {
      check(/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host || ''),'仅限本机访问',403);
      const url = new URL(req.url,'http://localhost');
      if (!url.pathname.startsWith('/api/')) return serve(req,res,url);
      if (req.headers.origin && !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(req.headers.origin)) {
        throw new ApiError('禁止跨站访问',403);
      }
      const body = req.method === 'POST' ? await readBody(req) : {};
      const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(req.headers.authorization || '')?.[1];
      json(res,200,await app.request(req.method,req.url,body,token));
    } catch (error) {
      if (error instanceof ApiError) json(res,error.status,{error:error.message,code:error.code});
      else {
        console.error(error);
        json(res,500,{error:'服务处理失败，请重试',code:'INTERNAL'});
      }
    }
  });
  try {
    await new Promise((ok,fail) => {
      server.once('error',fail);
      server.listen(port,'127.0.0.1',ok);
    });
  } catch (error) { app.close(); throw error; }
  const timer = setInterval(()=>{
    if (!demo && !app.one('SELECT 1 FROM sessions LIMIT 1')) return;
    try { app.advance(); } catch (error) { console.error('定时结算失败',error.message); }
  },500);
  timer.unref();
  server.once('close',()=>{ clearInterval(timer); app.close(); });
  return {app,server,url:'http://127.0.0.1:'+server.address().port,
    close:()=>new Promise((ok,fail)=>server.close(err=>err?fail(err):ok()))};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const {server,url,app} = await startServer();
  console.log(`素叶拍卖 ${url}/   后台 ${url}/admin/`);
  console.log(app.demo ? '本机演示，实名、签约、支付、通知均为本地流程，请勿提交真实资料。' : '演示账户已停用，正式身份、签约、支付和通知通道须另行接入。');
  console.log(app.redisUrl ? '已配置 Redis 竞价锁' : app.demo ? '单机演示使用 SQLite 事务串行写入' : '缺少 Redis，竞价写入已禁用');
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>server.close());
}
