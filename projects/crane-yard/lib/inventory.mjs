import { active, key, row, check, option, word, value, tons, warning, record, routeProblem } from './model.mjs';
import { makeAlarm } from './seed.mjs';

function checkLevel(s,p,now){
  p.updatedAt=now;
  p.warning=warning(p);
  const issue=s.alarms.find(a=>a.source==='stock' && a.pileId===p.id && !a.recoveredAt && ['待确认','处理中'].includes(a.status));
  if(!p.warning) {
    if(issue && !issue.recoveredAt) {
      issue.recoveredAt=now;
      issue.history.push(record(now,'仿真系统','库存已恢复至上下限范围，等待人工复归'));
    }
    return;
  }
  const title=p.material+'库存'+p.warning;
  const impact=`库存 ${p.stock} t，下限 ${p.min} t，上限 ${p.max} t`;
  const advice=p.stock<p.min?'复核实盘量并安排补料':'复核实盘量并安排分流';
  if(issue && !issue.recoveredAt && issue.title===title) {
    issue.impact=impact;
    return;
  }
  if(issue && !issue.recoveredAt) {
    issue.recoveredAt=now;
    issue.history.push(record(now,'仿真系统','原越限条件已解除'));
  }
  s.alarms.push(makeAlarm({title,impact,advice,time:now,level:'重要',category:'库存异常',source:'stock',pileId:p.id}));
}

function movement(s,ctx,p,delta,type,note,taskId,groupId){
  const before=p.stock, after=tons(before+delta);
  check(after>=0,'可用库存不足');
  check(after<=p.capacity,'变动后库存超出料堆容量');
  p.stock=after;
  s.ledger.push({id:key('L'),groupId,time:ctx.now,type,pileId:p.id,material:p.material,delta,before,after,taskId,user:ctx.user,note});
  checkLevel(s,p,ctx.now);
}

export function transfer(s,ctx,from,to,amount,note,taskId=''){
  const start=row(s.piles,from,'来源料堆'),end=row(s.piles,to,'目标料堆');
  const problem=routeProblem(s,{from,to,material:start.material},amount);
  check(!problem,problem);
  const groupId=taskId||key('G');
  movement(s,ctx,start,-amount,'转堆',note,taskId,groupId);
  movement(s,ctx,end,amount,'转堆',note,taskId,groupId);
}

function isOccupied(s,id) {
  return s.tasks.some(t=>active.includes(t.status) && (t.from===id || t.to===id));
}

export function inventory(s,ctx,a) {
  if(a.action==='saveMaterial'){
    const id=word(a.id,'物料编码',24);
    check(/^[a-zA-Z0-9][A-Za-z0-9_-]*$/.test(id),'物料编码请使用字母、数字、下划线或连字符');
    const name=word(a.name,'物料名称',32),spec=word(a.spec,'物料规格',80);
    check(typeof a.enabled==='boolean','请选择物料状态');
    const previous=s.materials.find(m=>m.id===id);
    check(!s.materials.some(m=>m.id!==id && (m.name===name || m.id.toLowerCase()===id.toLowerCase())),'物料编码或名称重复');
    if(previous && s.piles.some(p=>p.material===previous.name)){
      check(previous.name===name && a.enabled,'已关联料堆的物料不能更名或停用');
    }
    const next={id,name,spec,enabled:a.enabled,unit:'t'};
    ctx.detail=`${previous?previous.name+' '+previous.spec+' → ':'新增 '}${name} ${spec}，${a.enabled?'启用':'停用'}`;
    if(previous) Object.assign(previous,next);
    else s.materials.push(next);
    return;
  }
  if(a.action==='savePile'){
    const p=row(s.piles,a.id,'料堆');
    const name=word(a.name,'料堆名称',32);
    const capacity=value(a.capacity,'容量'), min=value(a.min,'下限',true), max=value(a.max,'上限');
    const {enabled,material}=a;
    check(typeof enabled==='boolean','请选择料堆状态');
    check(!s.piles.some(v=>v.id!==p.id && v.name===name),'料堆名称重复');
    check(s.materials.some(m=>m.enabled && m.name===material),'请选择启用的物料');
    check(p.stock===0 || p.material===material,'请先清空料堆，再更换物料归属');
    check(!isOccupied(s,p.id) || (enabled && material===p.material && capacity===p.capacity),'作业中的料堆不可停用、更换物料或调整容量');
    check(min<max && max<=capacity && p.stock<=capacity,'请检查上下限、当前库存和容量');
    const describe=v=>`${v.name}，${v.material}，容量 ${v.capacity} t，限值 ${v.min}–${v.max} t，${v.enabled?'启用':'停用'}`;
    ctx.detail=describe(p)+' → ';
    Object.assign(p,{name,capacity,min,max,enabled,material});
    ctx.detail+=describe(p);
    checkLevel(s,p,ctx.now);
    return;
  }
  const p=row(s.piles,a.pileId,'料堆');
  const type=option(a.type,['入库','出库','盘点','调整','转堆'],'变动类型');
  const amount=value(a.quantity,type==='盘点'?'实盘量':'变动数量',type==='盘点',type==='调整');
  const note=word(a.note || type,'变动说明',200);
  check(p.enabled,'料堆已停用');
  check(!isOccupied(s,p.id) && !(type==='转堆' && isOccupied(s,a.to)),'料堆正在作业，暂不能手工记账');
  if(type==='转堆'){
    transfer(s,ctx,p.id,a.to,amount,note);
  } else {
    const delta=type==='盘点'?tons(amount-p.stock):type==='出库'?-amount:amount;
    movement(s,ctx,p,delta,type,note,'',key('G'));
  }
  ctx.target=p.id;
  ctx.detail=`${type} ${amount} t${type==='转堆'?'，目标 '+a.to:''}，${note}`;
}
