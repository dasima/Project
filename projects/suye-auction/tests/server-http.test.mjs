import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { startServer } from '../server/index.mjs';
import { openAuction } from '../server/auction.mjs';
import { withLock } from '../server/lock.mjs';

async function localServer(t,options={}) {
  const s = await startServer({demo:true,port:0,filename:':memory:',redisUrl:'',...options});
  t.after(()=>s.close());
  async function api(path,body,token) {
    const r=await fetch(s.url+'/api'+path,{
      method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
      body:body?JSON.stringify(body):undefined
    });
    return {status:r.status,body:await r.json()};
  }
  return {...s,api};
}

test('真实 HTTP 请求验证权限、媒体范围和安全响应',async t=>{
  const {url,api}=await localServer(t);
  assert.equal((await api('/catalog')).status,200);
  assert.equal((await api('/me')).status,401);
  assert.equal((await api('/me',undefined,'unknown')).status,401);
  const {body:{token}}=await api('/demo/login',{role:'buyer'});
  assert.equal((await api('/admin',undefined,token)).status,403);
  assert.equal((await api('/lots/5/bid',{type:'live',amount:5000,requestId:'t1'},token)).status,200);
  assert.equal((await api('/lots/5?poll=1',undefined,token)).body.mine.leading,true);
  assert.equal((await api('/lots/5?poll=1')).body.mine.leading,false);
  const file=await fetch(url+'/assets/jade-1.jpg',{headers:{Range:'bytes=0-255'}});
  assert.equal(file.status,206);assert.equal((await file.arrayBuffer()).byteLength,256);
  assert.equal((await fetch(url+'/server/schema.sql')).status,404);
  assert.equal((await fetch(url+'/api/catalog',{headers:{Origin:'https://example.invalid'}})).status,403);
  const invalid=await fetch(url+'/api/demo/login',{method:'POST',body:'{' ,headers:{'Content-Type':'application/json'}});
  assert.equal(invalid.status,400);
});

test('本机 HTTP 并发重放，残余 8 秒只延一次且只记一笔',async t=>{
  let now = Date.UTC(2026,11,15);
  const {app,api}=await localServer(t,{clock:()=>now});
  const {body:{token}}=await api('/demo/login',{role:'buyer'});
  const end=app.getLot('5').endAt;
  now=end-8000;
  const results=await Promise.all(Array.from({length:32},()=>api('/lots/5/bid',{type:'proxy',amount:5300,requestId:'same'},token)));
  assert.equal(results.filter(r=>r.status===200).length,32);
  assert.equal(results.filter(r=>r.body.replayed).length,31);
  assert.equal(app.one("SELECT COUNT(*) AS n FROM bids WHERE lotId='5'").n,1);
  assert.equal(app.getLot('5').endAt,end+30000);
});

test('生产模式禁用演示登录，缺少 Redis 时禁止竞价',async t=>{
  const {api}=await localServer(t,{demo:false});
  assert.equal((await api('/demo/login',{role:'admin'})).status,403);
  assert.equal((await api('/lots/1/bid',{type:'live',amount:1000,requestId:'x'})).body.code,'REDIS_REQUIRED');
  assert.equal((await api('/catalog')).body.code,'NOT_CONFIGURED');
});

test('Redis RESP 协议测试替身，争锁重试、鉴权、选库、凭令牌释放及故障拒写',async t=>{
  const trace=[];
  let attempts=0;
  const server=createServer(socket=>{
    let request='';
    socket.on('data',chunk=>{
      request+=chunk.toString();
      if (!request.endsWith('\r\n') || !(request.includes('\r\nSET\r\n') || request.includes('\r\nEVAL\r\n'))) return;
      trace.push(request);
      const reply=request.includes('\r\nEVAL\r\n') ? ':1' : attempts++===0 ? '$-1' : '+OK';
      socket.end('+OK\r\n+OK\r\n'+reply+'\r\n');
    });
  });
  await new Promise((ok,fail)=>{ server.once('error',fail);server.listen(0,'127.0.0.1',ok); });
  t.after(()=>{ if (server.listening) server.close(); });
  const options={redisUrl:'redis://demo:secret@127.0.0.1:'+server.address().port+'/2',demo:true};
  let count=0;
  const value=await withLock(options,'test:session',()=>++count);
  assert.equal(value,1);
  assert.equal(trace.length,3);
  assert.match(trace[0],/\r\nAUTH\r\n/);
  assert.match(trace[0],/\r\nSELECT\r\n/);
  assert.match(trace[1],/\r\nNX\r\n.*\r\nPX\r\n.*\r\n10000\r\n/);
  const token=trace[1].match(/\r\n([0-9a-f-]{36})\r\n/)[1];
  assert.ok(trace[2].endsWith(token+'\r\n'));
  assert.match(trace[2],/redis.call\('get',KEYS\[1\]\)==ARGV\[1\]/);
  await new Promise(ok=>server.close(ok));
  await assert.rejects(withLock(options,'test:session',()=>count++),{code:'REDIS_UNAVAILABLE'});
  assert.equal(count,1);
});

test('磁盘重启后保留领先者、私有代理、交易流水和请求去重记录',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'suye-sqlite-'));
  const filename=join(dir,'auction.sqlite');
  let app=openAuction({filename});
  t.after(()=>{
    if (app.db.isOpen) app.close();
    assert.equal(dirname(resolve(dir)),resolve(tmpdir()));
    assert.match(basename(dir),/^suye-sqlite-[a-zA-Z0-9_-]{6}$/);
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  });
  const {token}=await app.request('POST','/api/demo/login',{role:'buyer'});
  const body={type:'proxy',amount:6500,requestId:'persist-1'};
  await app.request('POST','/api/lots/5/bid',body,token);
  app.close();
  app=openAuction({filename});
  const detail=await app.request('GET','/api/lots/5?poll=1',{},token);
  assert.equal(detail.mine.limit,6500);
  assert.equal(detail.bids.length,1);
  assert.equal((await app.request('POST','/api/lots/5/bid',body,token)).replayed,true);
});
