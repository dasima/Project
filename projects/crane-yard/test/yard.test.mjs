import test from 'node:test';
import assert from 'node:assert/strict';
import { Yard } from '../lib/store.mjs';
import { roles, faults, tons } from '../lib/model.mjs';

const base=Date.parse('2026-12-15T12:30:00+08:00');
function provision(t) {
  let clock=base;
  const y=new Yard(':memory:',()=>clock);
  t.after(()=>y.close());
  function send(action,fields={},role=0){
    clock+=1000;
    return y.act({action,confirm:true,...fields},roles[role]);
  }
  const control=(command,fields={},role=0)=>send('control',{id:'C01',command,...fields},role);
  return {y,send,control,tick:ms=>clock+=ms};
}
const task=(s,id='T-1057')=>s.tasks.find(t=>t.id===id);
const pile=(s,id)=>s.piles.find(p=>p.id===id);
const total=s=>tons(s.piles.reduce((n,p)=>n+p.stock,0));
const row={type:'归堆',from:'A3',to:'B3',material:'石灰石',quantity:15.125,priority:'中',planAt:new Date(base+20000).toISOString()};

test('演示数据一致，近七天流水连续且设备时段无空洞',t=>{
  const {y}=provision(t),s=y.get();
  assert.equal(s.simulation,true);
  assert.equal(s.alarms.filter(a=>a.status!=='已关闭').length,3);
  assert.equal(s.tasks.filter(t=>t.status==='排队中').length,3);
  assert.equal(s.cranes[0].status,'运行中');
  assert.equal(s.cranes[1].status,'空闲');
  assert.ok(s.snapshots.length>20);
  for(const p of s.piles) {
    let balance=p.stock;
    for(const e of s.ledger.filter(x=>x.pileId===p.id)) {
      assert.equal(e.after,balance);
      assert.equal(tons(e.before+e.delta),balance);
      assert.ok(e.before>=0 && e.before<=p.capacity);
      balance=e.before;
    }
  }
  for(const c of s.cranes) {
    const parts=s.segments.filter(x=>x.craneId===c.id);
    assert.equal(parts.at(-1).end,s.now);
    assert.equal(Date.parse(parts[0].start),base-7*86400000);
    parts.forEach((p,i)=>{
      assert.ok(p.start<=p.end);
      if(i) assert.equal(parts[i-1].end,p.start);
    });
  }
  for(const t of s.tasks.filter(t=>t.status==='已完成')){
    const changes=s.ledger.filter(l=>l.taskId===t.id);
    assert.equal(changes.length,2);
    assert.equal(changes.find(e=>e.pileId===t.to).delta,t.actual);
    assert.equal(changes.find(e=>e.pileId===t.from).delta,-t.actual);
  }
});

test('创建、编辑、排序、派发、接收、执行、暂停、恢复、完工与防重复记账',t=>{
  const {y,send,tick}=provision(t);
  let s=send('createTask',row,1);
  const id=s.tasks.find(t=>t.id==='T-1061').id;
  s=send('editTask',{...row,id,quantity:15.675,priority:'高'},1);
  assert.equal(s.tasks.filter(t=>t.status==='排队中')[0].id,id);
  s=send('reorderTask',{id,direction:'down'},1);
  assert.equal(s.tasks.filter(t=>t.status==='排队中')[1].id,id);
  const [advice]=task(s,id).recommendations;
  assert.equal(advice.craneId,'C02');
  assert.equal(advice.ok,true);
  s=send('dispatch',{id,craneId:'C02'},1);
  assert.equal(task(s,id).status,'已派发');
  assert.throws(()=>send('start',{id},2),/已派发/);
  send('accept',{id},2);
  send('start',{id},2);
  tick(61000);
  s=send('pause',{id},2);
  const progress=task(s,id).progress;
  assert.ok(progress>0 && progress<100);
  tick(90000);
  assert.equal(task(y.get(),id).progress,progress);
  assert.equal(task(y.get(),id).runSeconds,62);
  send('resume',{id},2);
  const before=total(s),source=pile(s,'A3').stock;
  s=send('complete',{id,actual:15.625},2);
  assert.equal(task(s,id).status,'已完成');
  assert.equal(task(s,id).actual,15.625);
  assert.equal(total(s),before);
  assert.equal(pile(s,'A3').stock,source-15.625);
  assert.equal(s.cranes[1].taskId,'');
  assert.throws(()=>send('complete',{id,actual:15.625}),/已完成/);
  assert.equal(y.get().ledger.filter(l=>l.taskId===id).length,2);
  assert.equal(y.get().logs[0].result,'拒绝');
});

test('调度校验占用、同料、物料状态、库存、容量、禁用和过期版本',t=>{
  const {send,y}=provision(t);
  const s=y.get();
  assert.throws(()=>send('dispatch',{id:'T-1058',craneId:'C01'}),/占用/);
  assert.throws(()=>send('dispatch',{id:'T-1060',craneId:'C02'}),/占用/);
  assert.throws(()=>send('createTask',{...row,to:'B1'}),/同一物料/);
  assert.throws(()=>send('createTask',{...row,material:'煤'}),/物料不存在/);
  assert.throws(()=>send('createTask',{...row,quantity:3000}),/库存不足/);
  assert.throws(()=>send('createTask',{...row,quantity:2000}),/容量不足/);
  assert.throws(()=>send('createTask',{...row,quantity:0.00001}),/小数/);
  assert.throws(()=>send('createTask',{...row,quantity:-1}),/负数/);
  assert.throws(()=>send('createTask',{...row,from:'B3'}),/不能相同/);
  assert.throws(()=>send('complete',{id:'T-1057',actual:999999}),/库存不足/);
  assert.equal(y.get().ledger.length,s.ledger.length);
  assert.equal(y.get().revision,s.revision);
  send('savePile',{...pile(s,'A3'),enabled:false});
  assert.throws(()=>send('dispatch',{id:'T-1058',craneId:'C02'}),/禁用/);
  assert.throws(()=>send('cancel',{id:'T-1058',revision:s.revision}),/数据已更新/);
  assert.equal(y.get().revision,s.revision+1);
  const unblocked=send('savePile',{...pile(s,'A3'),enabled:true});
  assert.equal(task(unblocked,'T-1058').recommendations[0].ok,true);
  send('complete',{id:'T-1057',actual:236.5});
  assert.throws(()=>send('dispatch',{id:'T-1058',craneId:'C01'}),/停放位置冲突/);
});

test('拒绝越权、伪造角色、未确认操作并留痕',t=>{
  const {send,y,control}=provision(t);
  assert.throws(()=>send('cancel',{id:'T-1058',role:roles[0]},4),/权限/);
  assert.throws(()=>send('stock',{pileId:'A3',quantity:2,type:'出库'},2),/权限/);
  assert.throws(()=>control('急停',{},1),/权限/);
  assert.throws(()=>control('排除故障',{},2),/权限/);
  assert.throws(()=>control('接管',{},3),/权限/);
  assert.throws(()=>control('急停',{confirm:false}),/先确认/);
  assert.throws(()=>send('dispatch',{id:'T-1058',craneId:'C02',confirm:false}),/先确认/);
  assert.equal(y.get().logs.filter(l=>l.result==='拒绝').length,7);
  assert.equal(y.get().cranes[0].status,'运行中');
  assert.equal(send('role',{role:roles[1]},4).role,roles[1]);
});

test('现场优先，交回、接管、切换模式均不自动恢复任务，超时需复核',t=>{
  const {control,send}=provision(t);
  assert.throws(()=>control('切换模式',{mode:'半自动'}),/先暂停/);
  let s=control('交回',{},2);
  assert.equal(s.cranes[0].owner,'现场');
  assert.equal(task(s).status,'已暂停');
  assert.throws(()=>send('resume',{id:'T-1057'}),/现场持有/);
  assert.throws(()=>control('切换模式',{mode:'自动'}),/现场持有/);
  control('接管',{},2);
  s=control('切换模式',{mode:'半自动'},2);
  assert.equal(s.cranes[0].mode,'半自动');
  assert.equal(task(s).status,'已暂停');
  const resumed=send('resume',{id:'T-1057'},2);
  assert.equal(task(resumed).progress,task(s).progress);
  s=control('模拟超时',{},2);
  assert.equal(s.logs[0].result,'超时');
  assert.equal(task(s).status,'已暂停');
  assert.equal(s.alarms[0].category,'控制异常');
});

test('七种故障均暂停任务，故障存在时拒绝恢复，排除后需人工恢复',t=>{
  const {control,send}=provision(t);
  for(const fault of faults){
    const s=control('模拟故障',{fault},3);
    assert.equal(s.cranes[0].fault,fault);
    assert.equal(task(s).status,'已暂停');
    assert.equal(s.alarms[0].title,fault);
    assert.throws(()=>send('resume',{id:'T-1057'}),/设备处于/);
    assert.equal(task(control('排除故障',{},3)).status,'已暂停');
    send('resume',{id:'T-1057'});
  }
});

test('急停复位不得清掉前序故障或检修状态',t=>{
  const {control,send}=provision(t);
  control('模拟故障',{fault:'设备互锁'});
  control('急停');
  assert.equal(control('复位').cranes[0].status,'故障');
  assert.throws(()=>send('resume',{id:'T-1057'}),/互锁/);
  control('排除故障');
  control('检修',{id:'C02'},3);
  control('急停',{id:'C02'});
  assert.equal(control('复位',{id:'C02'}).cranes[1].status,'检修');
  assert.throws(()=>send('dispatch',{id:'T-1058',craneId:'C02'}),/检修/);
  assert.equal(control('结束检修',{id:'C02'},3).cranes[1].status,'空闲');
});

test('报警须消除触发条件，转派、备注、确认、复归、关闭保留历史',t=>{
  const {send,control}=provision(t);
  const id=control('急停').alarms[0].id;
  const act=(op,more)=>send('alarm',{op,id,...more},3).alarms.find(a=>a.id===id);
  assert.throws(()=>act('关闭'),/复归/);
  assert.throws(()=>act('复归'),/确认/);
  act('转派',{assignee:'值班组'});
  act('确认');
  act('备注',{note:'检查仿真记录'});
  assert.throws(()=>act('复归'),/未消除/);
  control('复位',{},3);
  act('复归');
  const alarm=act('关闭');
  assert.equal(alarm.status,'已关闭');
  assert.equal(alarm.assignee,'值班组');
  assert.equal(alarm.history.length,7);
  assert.ok(alarm.time<alarm.ackAt && alarm.ackAt<alarm.closedAt);
  assert.throws(()=>act('备注',{note:'再次处理'}),/已关闭/);
});

test('负库存、越容与作业占用均拦截，库存预警随补料恢复，转堆守恒',t=>{
  const {y,send}=provision(t);
  const move=(type,quantity,pileId='B2',to='')=>send('stock',{type,quantity,pileId,to,note:'测试单据'},1);
  const id=y.get().alarms.find(a=>a.source==='stock').id;
  send('alarm',{op:'确认',id});
  assert.throws(()=>send('alarm',{op:'复归',id}),/未消除/);
  assert.throws(()=>move('出库',500),/不足/);
  assert.throws(()=>move('入库',3000),/容量/);
  assert.throws(()=>move('盘点',30,'A1'),/正在作业/);
  assert.throws(()=>move('转堆',30,'A2','A3'),/同一物料/);
  move('入库',20);
  send('alarm',{op:'复归',id});
  send('alarm',{op:'关闭',id});
  const prior=total(y.get());
  const state=move('转堆',22.025,'A2','B2');
  assert.equal(total(state),prior);
  assert.equal(pile(state,'B2').stock,527.025);
  assert.equal(state.ledger[0].groupId,state.ledger[1].groupId);
  assert.equal(move('调整',-0.025).ledger[0].after,527);
  assert.equal(move('盘点',485).ledger[0].delta,-42);
  assert.equal(y.get().alarms[0].source,'stock');
  assert.equal(move('出库',120).ledger[0].after,365);
  const repeated=move('出库',1).alarms.filter(a=>a.source==='stock' && !a.recoveredAt);
  assert.equal(repeated.length,1);
  assert.match(repeated[0].impact,/364 t/);
});

test('物料防重，料堆归属变更须清空，阈值按容量校验',t=>{
  const {y,send}=provision(t);
  const material={id:'M900',name:'石英砂',spec:'砂',enabled:true};
  const p=pile(y.get(),'A2');
  send('saveMaterial',material);
  assert.throws(()=>send('saveMaterial',{...material,id:'M901'}),/重复/);
  assert.throws(()=>send('saveMaterial',{...material,id:'M002',name:'新焦炭'}),/关联/);
  assert.throws(()=>send('savePile',{...p,material:'石英砂'}),/清空/);
  assert.throws(()=>send('savePile',{...p,max:p.capacity+1}),/上下限/);
  send('stock',{type:'盘点',pileId:p.id,quantity:0});
  const s=send('savePile',{...p,material:'石英砂'});
  assert.equal(pile(s,p.id).material,'石英砂');
  assert.equal(pile(s,p.id).stock,0);
  assert.equal(task(s,'T-1059').recommendations.some(r=>r.ok),false);
});

test('取消和异常结束均释放设备，不产生计量流水',t=>{
  const {y,send}=provision(t);
  const prev=y.get();
  const s=send('abort',{id:'T-1057',reason:'需复核计量结果'});
  assert.equal(s.alarms[0].title,'任务异常结束');
  assert.equal(s.cranes[0].status,'空闲');
  assert.equal(task(s).status,'异常结束');
  assert.equal(task(send('cancel',{id:'T-1058'}),'T-1058').status,'已取消');
  assert.equal(y.get().ledger.length,prev.ledger.length);
});
