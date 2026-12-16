import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Yard } from '../lib/store.mjs';
import { roles } from '../lib/model.mjs';
import { buildServer } from '../server.mjs';
import { copyYard } from '../lib/backup.mjs';

const base=Date.parse('2026-12-15T12:30:00+08:00');

test('SQLite 事务中断完整回滚，跨实例版本互斥且重启后状态和回放持久化',t=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'yard-test-'));
  t.after(()=>temp.remove());
  const path=join(temp.path,'state.sqlite');
  const y=new Yard(path,()=>base),other=new Yard(path,()=>base+2000);
  try {
    const before=y.get();
    y.db.exec("CREATE TRIGGER block_test BEFORE INSERT ON ledger WHEN json_extract(NEW.body,'$.pileId')='B1' BEGIN SELECT RAISE(ABORT,'test rollback'); END");
    assert.throws(()=>y.act({action:'complete',id:'T-1057',actual:42,confirm:true}),/rollback/);
    assert.deepEqual(y.get().piles,before.piles);
    assert.equal(y.get().ledger.length,before.ledger.length);
    assert.equal(y.get().revision,before.revision);
    y.db.exec('DROP TRIGGER block_test');
    const next=y.act({action:'complete',id:'T-1057',actual:42,confirm:true});
    assert.equal(other.get().revision,next.revision);
    assert.throws(()=>other.act({action:'cancel',id:'T-1058',revision:before.revision,confirm:true}),/数据已更新/);
    other.capture();
  } finally { y.close(); other.close(); }
  const restarted=new Yard(path,()=>base+10000);
  try {
    assert.equal(restarted.get().tasks.find(t=>t.id==='T-1057').status,'已完成');
    assert.equal(restarted.get().snapshots.at(-2).time,new Date(base+2000).toISOString());
  } finally {
    restarted.close();
  }
});

test('在线备份包含 WAL 中已提交的变更，恢复到新库且拒绝覆盖',async t=>{
  const temp=mkdtempDisposableSync(join(tmpdir(),'yard-backup-'));
  t.after(()=>temp.remove());
  const [source,copy,dest]=['source','copy','restored'].map(name=>join(temp.path,name+'.sqlite'));
  const y=new Yard(source,()=>base);
  try {
    y.act({action:'complete',id:'T-1057',actual:155,confirm:true});
    const info=await copyYard(source,copy);
    assert.equal(info.revision,2);
    y.act({action:'cancel',id:'T-1059',confirm:true});
    await assert.rejects(copyYard(source,copy),/已存在/);
    await assert.rejects(copyYard(copy,source),/已存在/);
    await copyYard(copy,dest);
    const recovered=new Yard(dest,()=>base+5000);
    try {
      const s=recovered.get();
      assert.equal(s.revision,2);
      assert.equal(s.tasks.find(t=>t.id==='T-1057').actual,155);
      assert.equal(s.tasks.find(t=>t.id==='T-1059').status,'排队中');
      assert.equal(s.ledger.filter(l=>l.taskId==='T-1057').length,2);
    } finally { recovered.close(); }
  } finally { y.close(); }
});

test('本地 HTTP 同源校验及会话角色隔离，错误响应为 JSON，数据库不可下载',async t=>{
  const app=buildServer({path:':memory:'});
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>app.close(resolve)));
  const url='http://127.0.0.1:'+app.address().port;
  const first=await fetch(url+'/api/state');
  assert.equal((await first.json()).simulation,true);
  const cookie=first.headers.get('set-cookie').split(';')[0];
  const post=(data,origin=url)=>fetch(url+'/api/action',{method:'POST',headers:{cookie,origin,'content-type':'application/json'},body:JSON.stringify(data)});
  assert.equal((await (await post({action:'role',role:roles[4]})).json()).role,roles[4]);
  assert.equal((await post({action:'cancel',confirm:true,id:'T-1058',role:roles[0]})).status,403);
  assert.equal((await (await fetch(url+'/api/state')).json()).role,roles[0]);
  assert.equal((await post({action:'role',role:roles[0]},'http://example.invalid')).status,403);
  assert.equal((await fetch(url+'/data/yard.sqlite')).status,404);
  assert.equal((await fetch(url+'/server.mjs')).status,404);
  assert.equal((await fetch(url+'/')).status,200);
  assert.equal((await (await post({action:'constructor'})).json()).error,'不支持的操作');
});
