import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openAuction } from '../server/auction.mjs';
import { CURRENT, HOUR } from '../server/fixtures.mjs';
import { compete, DEFAULT_STEPS, reachable, stepAt, validateSteps } from '../server/bidding.mjs';

const profile = {nickname:'测试者',realName:'演示姓名',address:'演示地址',phone:'13800000001',email:'test@example.invalid'};
const signature = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
async function fixture(t) {
  let now = Date.UTC(2026,11,15);
  const app = openAuction({ clock:()=>now });
  t.after(()=>app.close());
  const keys = {};
  async function login(role) {
    keys[role] = (await app.request('POST','/api/demo/login',{role})).token;
  }
  for (const role of ['buyer','vip','new','admin']) await login(role);
  const send = (who,path,data) => app.request(data ? 'POST':'GET','/api'+path,data,keys[who]);
  let i = 0;
  const bid = (who,lot,type,amount,requestId = 'test'+ ++i) => send(who,'/lots/'+lot+'/bid',{type,amount,requestId});
  const lot = (id,who='buyer') => send(who,'/lots/'+id+'?poll=1');
  const advance = n => { now=n; app.advance(); };
  return {app,now,send,bid,lot,advance,login};
}
const idle = {price:5000,leader:null,ceiling:0};

test('委托核算精确到分，仅委托人与管理员可见，登记后禁止覆盖和回退',async t=>{
  const {app,send,now}=await fixture(t);
  const entry={title:'青玉蝉',phone:profile.phone,description:'试算'};
  const settlement={hammer:1000.29,commission:0.1,expenses:0.2,reference:'SY-0001',note:'已核验'};
  await assert.rejects(send('new','/consignments',{...entry,settlement}),{status:400});
  await send('new','/consignments',entry);
  const item=(await send('new','/me')).consignments[0];
  const path='/admin/consignments/'+item.id+'/status';
  const b={status:'已结算',settlement:{...settlement,net:42,at:0}};
  await assert.rejects(send('new',path,b),{status:403});
  const ledgerBefore=app.one('SELECT COUNT(*) AS n FROM ledger').n;
  const results=await Promise.allSettled([send('admin',path,b),send('admin',path,b)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const mine=await send('new','/me');
  assert.deepEqual(mine.consignments[0].settlement,{...settlement,net:999.99,at:now});
  assert.deepEqual((await send('admin','/admin')).consignments.find(c=>c.id===item.id).settlement,mine.consignments[0].settlement);
  assert.doesNotMatch(JSON.stringify(await send('buyer','/me')),/SY-0001/);
  assert.doesNotMatch(JSON.stringify(await send('anonymous','/catalog')),/SY-0001/);
  assert.equal(app.one('SELECT netFen FROM consignment_settlements').netFen,99999);
  assert.equal(app.one('SELECT COUNT(*) AS n FROM ledger').n,ledgerBefore);
  await assert.rejects(send('admin',path,{status:'已退回'}),{code:'SETTLEMENT_LOCKED'});
  await assert.rejects(send('admin',path,b),{code:'SETTLEMENT_LOCKED'});
  assert.throws(()=>app.run('DELETE FROM consignment_settlements'),/locked/);
  assert.throws(()=>app.run("UPDATE consignment_settlements SET reference='other'"),/locked/);
  assert.throws(()=>app.run("UPDATE consignments SET status='已退回' WHERE id=?",item.id),/locked/);
});

test('核算单校验金额与唯一编号，错误回滚，兼容仅更新进度后补登记',async t=>{
  const {app,send}=await fixture(t);
  const path='/admin/consignments/C1001/status';
  const settlement={hammer:100.01,commission:50.01,expenses:50,reference:'SY-0002'};
  await assert.rejects(send('admin',path,{status:'已上拍',settlement}),{status:400});
  for (const patch of [{hammer:0},{hammer:0.001},{commission:-1},{expenses:51},{reference:' '},{note:'x'.repeat(501)},{hammer:'100'}]) {
    await assert.rejects(send('admin',path,{status:'已结算',settlement:{...settlement,...patch}}),{status:400});
  }
  assert.equal(app.one("SELECT status FROM consignments WHERE id='C1001'").status,'新提交');
  await assert.rejects(send('admin',path,{status:'已结算'}),{code:'SETTLEMENT_REQUIRED'});
  // Legacy imports may already be marked as settled without an attached statement.
  app.run("UPDATE consignments SET status='已结算' WHERE id='C1001'");
  assert.equal((await send('admin','/admin')).consignments[0].settlement,null);
  await send('admin',path,{status:'已结算',settlement});
  assert.equal((await send('admin','/admin')).consignments[0].settlement.net,0);
  await send('buyer','/consignments',{title:'复测',phone:profile.phone,description:'试算'});
  const item=(await send('buyer','/me')).consignments[0];
  await assert.rejects(send('admin','/admin/consignments/'+item.id+'/status',{status:'已结算',settlement}),{code:'REFERENCE_USED'});
  assert.equal((await send('buyer','/me')).consignments[0].status,'新提交');
});

test('首口价格固定，实时出价逐笔追加，领先者不自抬',()=>{
  let a = compete(idle,'A','live',5300);
  assert.deepEqual(a,{price:5000,leader:'A',ceiling:5000,rows:[['A',5000]]});
  assert.throws(()=>compete(a,'A','live',5100),/已领先/);
  assert.deepEqual(compete(a,'A','proxy',5300).rows,[]);
  for (const [user,amount] of [['B',5100],['A',5200],['B',5300]]) {
    a=compete(a,user,'live',amount);
    assert.deepEqual(a.rows,[[user,amount]]);
  }
});

test('实时撞代理三段流水完全符合需求第 3 页',()=>{
  let a=compete(idle,'A','proxy',5300);
  a=compete(a,'B','live',5100);
  assert.deepEqual(a.rows,[['B',5100],['A',5100],['A',5200]]);
  a=compete(a,'B','live',5300);
  assert.deepEqual(a.rows,[['B',5300],['A',5300]]);
  a=compete(a,'B','live',5400);
  assert.deepEqual(a.rows,[['B',5400]]);
  assert.equal(a.leader,'B');
});

test('代理对撞、同毫秒先到、一次撤销及超越，流水禁止改删',async t=>{
  const {app,bid,lot,send} = await fixture(t);
  await bid('buyer',5,'proxy',5300);
  const A=(await lot(5)).lot.leader;
  await bid('vip',5,'proxy',6000);
  const B=(await lot(5)).lot.leader;
  assert.notEqual(A,B);
  await bid('buyer',5,'proxy',6000);
  assert.equal((await lot(5)).lot.leader,B);
  await bid('buyer',5,'proxy',7000);
  const expected=[[A,5000],[B,5300],[A,5300],[B,5400],[A,6000],[B,6000],[A,6100]];
  const before=await lot(5);
  assert.deepEqual(before.bids.map(x=>[x.plate,x.price]).reverse(),expected);
  assert.equal(before.mine.limit,7000);
  await assert.rejects(send('vip','/lots/5/cancel',{}));
  await send('buyer','/lots/5/cancel',{});
  assert.equal(app.getLot('5').ceiling,6100);
  assert.deepEqual((await lot(5)).bids,before.bids);
  await bid('vip',5,'live',6200);
  assert.equal((await lot(5)).lot.leader,B);
  assert.throws(()=>app.run('DELETE FROM bids'),/append-only/);
  assert.throws(()=>app.run('UPDATE bids SET price=1'),/append-only/);
});

test('阶梯跨档、手动跳价、自定义非对齐起点',()=>{
  assert.equal(stepAt(5000,DEFAULT_STEPS),100);
  for (const [from,to,result] of [[4950,5100,true],[4950,5050,false],[195,210,true],[195,205,false],[9950,10250,true],[9950,10150,false],[0,1000000000,true]]) {
    assert.equal(reachable(from,to,DEFAULT_STEPS),result);
  }
  for (const rows of [[],[[0,0]],[[3,5]],[[0,5],[0,20]],[[0,5],[20,-5]]]) assert.throws(()=>validateSteps(rows));
});

test('公开数据严格隔离代理价、身份与管理员接口，轮询不增加浏览',async t=>{
  const {send,bid,lot} = await fixture(t);
  await bid('buyer',5,'proxy',32800);
  assert.equal((await lot(5)).mine.limit,32800);
  for (const actor of ['anonymous','vip']) {
    const detail = await lot(5,actor);
    assert.equal(detail.mine.limit,null);
    assert.doesNotMatch(JSON.stringify(detail),/32800|ceiling|proxyAt|buyer|guest1|userId/);
    assert.doesNotMatch(JSON.stringify(await send(actor,'/catalog')),/32800|ceiling|proxyAt|buyer|guest1|userId/);
    await assert.rejects(send(actor,'/admin'),{status:403});
    await assert.rejects(send(actor,'/admin/session',{deposit:1}),{status:403});
  }
  const admin=await send('admin','/admin');
  assert.ok(admin.proxies.some(p=>p.lotId==='5' && p.limit===32800));
  const n=(await lot(5)).lot.views;
  await send('vip','/lots/5');
  assert.equal((await lot(5)).lot.views,n+1);
  assert.equal((await lot(5)).lot.views,n+1);
  await assert.rejects(send('vip','/lots/9999'),{status:404});
  await assert.rejects(send('vip','/orders/O103/pay',{}),{status:404});
});

test('资格校验、协议重签、拒绝漏勾、重复交保幂等、VIP 只免保证金',async t=>{
  const {app,send,bid}=await fixture(t);
  await assert.rejects(bid('new',5,'live',5000),{code:'PROFILE_REQUIRED'});
  await send('new','/profile',profile);
  await assert.rejects(send('new','/deposit',{agreed:true}),{code:'SIGN_REQUIRED'});
  await assert.rejects(send('new','/sign',{signature:'invalid',version:'1.0'}));
  await send('new','/sign',{signature,version:'1.0'});
  await assert.rejects(bid('new',5,'live',5000),{code:'DEPOSIT_REQUIRED'});
  await assert.rejects(send('new','/deposit',{agreed:false}));
  await Promise.all([1,2,3].map(()=>send('new','/deposit',{agreed:true})));
  assert.equal(app.one("SELECT COUNT(*) AS n FROM consents WHERE userId='new'").n,1);
  assert.equal((await send('new','/me')).deposits.length,1);
  await bid('new',5,'live',5000);
  await bid('vip',5,'live',5100);
  await assert.rejects(send('admin','/admin/session',{agreement:'修改协议'}),{status:409});
  await send('admin','/admin/session',{version:'2.0',agreement:'演示协议第 2 版'});
  assert.equal((await send('vip','/me')).user.signed,false);
  await assert.rejects(bid('vip',6,'live',2800),{code:'SIGN_REQUIRED'});
  await assert.rejects(send('vip','/sign',{signature,version:'1.0'}),{status:409});
  await send('vip','/sign',{signature,version:'2.0'});
  await bid('vip',6,'live',2800);
  await assert.rejects(send('admin','/admin/session',{version:'1.0'}),{status:409});
});

for (const remaining of [10000,5000,1000]) test('最后 '+remaining+' 毫秒仅延时一次，整条后续时间轴顺延，重放不落第二笔',async t=>{
  const {lot,advance,bid,app}=await fixture(t);
  const oldEnd=(await lot(5)).lot.endAt;
  const next=(await lot(6)).lot.endAt;
  advance(oldEnd-remaining);
  await assert.rejects(bid('buyer',5,'live',5001),{code:'BAD_STEP'});
  assert.equal((await lot(5)).lot.endAt,oldEnd);
  const responses=await Promise.all(Array.from({length:12},()=>bid('buyer',5,'proxy',5300,'request-1')));
  assert.equal(responses.filter(r=>r.replayed).length,11);
  assert.equal((await lot(5)).bids.length,1);
  assert.equal((await lot(5)).lot.endAt,oldEnd+30000);
  assert.equal((await lot(6)).lot.endAt,next+30000);
  await assert.rejects(bid('buyer',5,'proxy',5400,'request-1'),{code:'REPLAY_CONFLICT'});
  advance(oldEnd+25000);
  await bid('vip',5,'live',5100);
  assert.equal((await lot(5)).lot.endAt,oldEnd+30000);
  advance(oldEnd+30000);
  await assert.rejects(bid('buyer',5,'proxy',5400),{code:'ENDED'});
  assert.equal(app.one("SELECT COUNT(*) AS n FROM orders WHERE lotId='5'").n,1);
  assert.equal((await bid('buyer',5,'proxy',5300,'request-1')).replayed,true);
});

test('结拍五分钟前动态提醒，顺延不重发，撤拍取消提醒且保留位置',async t=>{
  const {app,advance,lot,bid,send}=await fixture(t);
  const end=(await lot(1)).lot.endAt;
  const count=()=>app.one("SELECT COUNT(*) AS n FROM notifications WHERE userId='buyer' AND event='closing-1'").n;
  advance(end-300001);assert.equal(count(),0);
  advance(end-300000);assert.equal(count(),1);
  advance(end-5000);
  await bid('vip',1,'live',6300);
  app.advance();assert.equal(count(),1);
  const second=(await lot(2)).lot.endAt;
  await send('admin','/admin/lots/1/withdraw',{reason:'品相复核'});
  assert.equal(count(),0);
  assert.equal((await lot(2)).lot.endAt,second);
  advance(end+30000);
  assert.equal((await lot(1)).lot.status,'withdrawn');
  assert.equal(app.one("SELECT 1 FROM orders WHERE lotId='1'"),undefined);
});

test('故障回滚领先者、流水、请求幂等和顺延',async t=>{
  const {app,bid,lot,advance} = await fixture(t);
  const end=(await lot(5)).lot.endAt;
  advance(end-1000);
  app.db.exec("CREATE TRIGGER simulated_failure BEFORE UPDATE OF price ON lots BEGIN SELECT RAISE(ABORT,'db fault'); END");
  await assert.rejects(bid('buyer',5,'proxy',5300,'retry'),/db fault/);
  const l=await lot(5);
  assert.equal(l.bids.length,0);assert.equal(l.lot.leader,null);assert.equal(l.lot.endAt,end);
  app.db.exec('DROP TRIGGER simulated_failure');
  await bid('buyer',5,'proxy',5300,'retry');
  assert.equal((await lot(5)).bids.length,1);
});

test('全场结束时未中拍自动原路退还，多件中拍须全部付款且只退一次',async t=>{
  const {app,bid,send,lot,advance}=await fixture(t);
  await send('new','/profile',profile);
  await send('new','/sign',{signature,version:'1.0'});
  await send('new','/deposit',{agreed:true});
  await bid('buyer',5,'live',5000);
  await bid('buyer',6,'live',2800);
  const status = user => app.one('SELECT status FROM deposits WHERE sessionId=? AND userId=?',CURRENT,user).status;
  const end=(await lot(8)).lot.endAt;
  advance(end-1);
  assert.equal(status('new'),'frozen');
  const orders=(await send('buyer','/me')).orders.filter(o=>o.sessionId===CURRENT);
  assert.equal(orders.length,2);
  assert.equal(orders.find(o=>o.lotId==='5').amount,5270);
  await send('buyer','/orders/'+orders[0].id+'/pay',{});
  advance(end);
  assert.equal(status('new'),'refunded');
  assert.equal(status('buyer'),'frozen');
  await Promise.all([1,2,3].map(()=>send('buyer','/orders/'+orders[1].id+'/pay',{})));
  assert.equal(status('buyer'),'refunded');
  assert.equal(app.one("SELECT COUNT(*) AS n FROM ledger WHERE userId='buyer' AND sessionId=? AND type='auto'",CURRENT).n,1);
});

test('第 48 与 71 小时提醒一次，72 小时关单并转人工，线下到账后留痕退款',async t=>{
  const {app,send,bid,lot,advance,login}=await fixture(t);
  await bid('buyer',5,'live',5000);
  const end=(await lot(5)).lot.endAt;
  advance(end);
  const order=app.one("SELECT * FROM orders WHERE lotId='5'");
  const count=()=>app.one("SELECT COUNT(*) AS n FROM notifications WHERE event LIKE 'due-%' AND event LIKE ?",'%'+order.id).n;
  advance(end+48*HOUR-1);assert.equal(count(),0);
  advance(end+48*HOUR);app.advance();assert.equal(count(),1);
  advance(end+71*HOUR);app.advance();assert.equal(count(),2);
  advance(end+72*HOUR);
  await login('admin');await login('buyer');
  assert.equal(app.one("SELECT * FROM orders WHERE lotId='5'").status,'closed');
  await assert.rejects(send('buyer','/orders/'+order.id+'/pay',{}));
  const d=app.one("SELECT * FROM deposits WHERE sessionId=? AND userId='buyer'",CURRENT);
  assert.equal(d.status,'frozen');
  const route='/admin/deposits/'+d.id+'/refund';
  await assert.rejects(send('admin',route,{reason:'未到账'}),{status:409});
  await send('admin','/admin/orders/'+order.id+'/offline',{reason:'对公回单测试'});
  await assert.rejects(send('admin',route,{reason:' '}));
  const attempts=await Promise.allSettled([1,2].map(()=>send('admin',route,{reason:'已核验回单'})));
  assert.equal(attempts.filter(a=>a.status==='fulfilled').length,1);
  assert.equal(app.one("SELECT COUNT(*) AS n FROM ledger WHERE depositId=? AND type='manual'",d.id).n,1);
  assert.ok(app.one("SELECT 1 FROM audit WHERE reason LIKE '%已核验回单%' AND actor='admin'"));
});

test('后台明确违约扣除互斥，不能再退款或转线下到账',async t=>{
  const {app,send}=await fixture(t);
  const d=app.one("SELECT * FROM deposits WHERE userId='guest2'");
  const path='/admin/deposits/'+d.id;
  await send('admin',path+'/forfeit',{reason:'演示，已联系买家确认违约'});
  await assert.rejects(send('admin',path+'/forfeit',{reason:'重复'}));
  await assert.rejects(send('admin',path+'/refund',{reason:'重复'}));
  await assert.rejects(send('admin','/admin/orders/O102/offline',{reason:'重复'}));
  assert.equal(app.one("SELECT status FROM deposits WHERE id=?",d.id).status,'forfeited');
});

test('设置变更、追加拍品、VIP、送拍、关注历史与注销',async t=>{
  const {send,lot,login}=await fixture(t);
  await send('admin','/admin/session',{interval:180,commission:7.5,deposit:1000});
  assert.equal((await lot(3)).lot.endAt-(await lot(2)).lot.endAt,180000);
  const created=await send('admin','/admin/lots',{title:'演示玉件',image:'/assets/jade-1.jpg',startPrice:500,spec:'18 mm',weight:'5 g',description:'新拍品'});
  assert.equal(created.id,'9');
  await send('admin','/admin/users/new/vip',{vip:true});
  assert.equal((await send('new','/me')).user.vip,true);
  await send('new','/lots/9/follow',{following:true});
  await send('new','/lots/9');
  await send('new','/consignments',{title:'测试玉件',description:'演示记录',phone:profile.phone});
  const me=await send('new','/me');
  assert.deepEqual(me.favorites,['9']);assert.deepEqual(me.history,['9']);
  await assert.rejects(send('new','/account/close',{}),{status:409});
  await send('admin','/admin/consignments/'+me.consignments[0].id+'/status',{status:'已退回'});
  await send('new','/account/close',{});
  await assert.rejects(send('new','/me'),{status:401});
  await assert.rejects(login('new'),{status:403});
});
