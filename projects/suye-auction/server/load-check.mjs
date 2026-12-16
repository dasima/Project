/**
 * An isolated replay test against an ephemeral localhost server. The mutable
 * clock, fixture identity and disposable DB are confined to this process.
 */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { startServer } from './index.mjs';
const concurrency = Number(process.argv[2] ?? 16);
const requests = Number(process.argv[3] ?? 160);
if (!Number.isInteger(concurrency) || concurrency<1 || concurrency>128 ||
    !Number.isInteger(requests) || requests<concurrency || requests>5000) {
  throw Error('用法 node server/load-check.mjs 并发数(1–128) 总请求数(并发数至5000)');
}
let now = Date.UTC(2026,11,15,1);
const s = await startServer({port:0,filename:':memory:',demo:true,clock:()=>now,redisUrl:process.env.TEST_REDIS_URL || ''});
const post = async (path,body,token) => {
  const response=await fetch(s.url+'/api'+path,{method:'POST',
    headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
  return {status:response.status,body:await response.json()};
};
try {
  const tokens=await Promise.all(['buyer','vip'].map(async role=>(await post('/demo/login',{role})).body.token));
  const deadline = s.app.getLot('5').endAt;
  now=deadline-8000;
  let i=0;
  const latencies=[], counts={};
  const start=performance.now();
  async function worker() {
    while (i < requests) {
      const n=i++;
      const tick=performance.now();
      // Both accounts contest one limit, using an independent request ID for
      // each attempt. Equal bidders may tie exactly once at the public ceiling.
      const result=await post('/lots/5/bid',{type:'proxy',amount:5300,requestId:'load-'+n},tokens[n%2]);
      latencies.push(performance.now()-tick);
      const name=result.status===200?'accepted':result.body.code;
      counts[name]=(counts[name]||0)+1;
      assert.ok(result.status===200 || ['STALE_PRICE','LOCK_BUSY'].includes(name) ||
        (name==='INVALID' && result.body.error.includes('原上限')),JSON.stringify(result));
    }
  }
  await Promise.all(Array.from({length:concurrency},worker));
  const elapsed=performance.now()-start;
  latencies.sort((a,b)=>a-b);
  const p=q=>Math.round(latencies[Math.ceil(q*latencies.length)-1]);
  const lot=s.app.getLot('5');
  assert.equal(lot.endAt,deadline+30000);
  assert.equal(lot.price,5300);
  assert.equal(counts.accepted,2);
  assert.equal(s.app.one("SELECT COUNT(*) AS n FROM bids WHERE lotId='5'").n,3);
  now=lot.endAt;
  s.app.advance();
  assert.equal(s.app.one("SELECT COUNT(*) AS n FROM orders WHERE lotId='5'").n,1);
  assert.equal(s.app.one("SELECT userId FROM orders WHERE lotId='5'").userId,lot.leader);
  console.log(JSON.stringify({mode:process.env.TEST_REDIS_URL?'redis':'sqlite-memory',concurrency,requests,counts,
    elapsedMs:Math.round(elapsed),requestsPerSec:Math.round(1000*requests/elapsed),p50Ms:p(.5),p95Ms:p(.95),p99Ms:p(.99),
    result:'通过，延时一次、三条公开流水、一个赢家、一笔订单'},null,2));
} finally {
  await s.close();
}
