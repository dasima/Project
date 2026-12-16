import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { extname, resolve } from 'node:path';
import { Yard } from './lib/store.mjs';
import { roles, Rejected, check } from './lib/model.mjs';

const root=fileURLToPath(new URL('./public/',import.meta.url));
const dbPath=fileURLToPath(new URL('./data/yard.sqlite',import.meta.url));
const types={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.ico':'image/x-icon','.png':'image/png','.webp':'image/webp','.woff2':'font/woff2','.jpg':'image/jpeg'};

async function readJson(req) {
  check(/^application\/json(?:;|$)/i.test(req.headers['content-type']||''),'需要 JSON 请求',415);
  let bytes=0;
  const buffers=[];
  for await(const block of req){
    bytes+=block.length;
    check(bytes<=32768,'请求体过大',413);
    buffers.push(block);
  }
  try { return JSON.parse(Buffer.concat(buffers).toString('utf8')); }
  catch { throw new Rejected('JSON 格式错误'); }
}

export function buildServer({path=process.env.YARD_DB || dbPath,clock}={}) {
  const yard=new Yard(path,clock);
  const sessions=new Map();
  const timer=setInterval(()=>{
    try { yard.capture(); } catch(e) { console.error('保存仿真快照失败',e.message); }
  },30000);
  timer.unref();
  const server=createServer(async (req,res)=>{
    const send=(value,status=200,mime='application/json')=>{
      const data=Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value));
      const gzip=data.length>1024 && /\bgzip\b/.test(req.headers['accept-encoding']||'');
      if(gzip) res.setHeader('Content-Encoding','gzip');
      res.writeHead(status,{'Content-Type':mime+'; charset=utf-8','Cache-Control':'no-store','Vary':'Accept-Encoding',
        'X-Content-Type-Options':'nosniff','X-Frame-Options':'SAMEORIGIN','Referrer-Policy':'no-referrer',
        'Content-Security-Policy':"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; frame-ancestors 'self'; base-uri 'none'"});
      res.end(gzip?gzipSync(data,{level:2}):data);
    };
    try {
      const host=req.headers.host||'';
      check(/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host),'仅提供本地访问',403);
      if(req.headers.origin) check(req.headers.origin==='http://'+host,'仅允许本地同源请求',403);
      const {pathname}=new URL(req.url,'http://'+host);
      if(pathname==='/api/state' || pathname==='/api/action'){
        const reading=pathname==='/api/state';
        check(req.method===(reading?'GET':'POST'),'请求方法不支持',405);
        let session=/(?:^|;\s*)yard_sid=([a-f0-9-]+)/.exec(req.headers.cookie||'')?.[1];
        if(!sessions.has(session)){
          session=randomUUID();
          if(sessions.size>=512) sessions.delete(sessions.keys().next().value);
          sessions.set(session,roles[0]);
          res.setHeader('Set-Cookie',`yard_sid=${session}; HttpOnly; SameSite=Strict; Path=/`);
        }
        const data=reading?null:await readJson(req);
        const role=sessions.get(session);
        const state=reading?yard.get(role):yard.act(data,role);
        if(!reading) sessions.set(session,state.role);
        return send(state);
      }
      check(req.method==='GET' || req.method==='HEAD','请求方法不支持',405);
      const name=pathname==='/'?'index.html':pathname.slice(1);
      const mime=types[extname(name)];
      check(mime && /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(name),'资源不存在',404);
      send(await readFile(resolve(root,name)),200,mime);
    } catch(e) {
      if(e.code==='ENOENT') return send({error:'资源不存在'},404);
      if(e instanceof Rejected) return send({error:e.message},e.status);
      console.error(e);
      send({error:'服务异常，请检查本地日志'},500);
    }
  });
  server.once('close',()=>{ clearInterval(timer); yard.close(); });
  return server;
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const port=Number(process.env.PORT || 18796);
  const app=buildServer();
  app.on('error',error=>{
    console.error(error.code==='EADDRINUSE'?'端口已占用，请检查已运行的服务或调整 PORT':error.message);
    process.exitCode=1;
  });
  app.listen(port,'127.0.0.1',()=>console.log('料场数字孪生管理系统（本机仿真） http://127.0.0.1:'+app.address().port));
}
