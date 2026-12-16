import {
  roles,users,types,priorities,modes,faults,iso,key,check,option,word,value,row,record,
  taskAt,craneAt,compareQueue,routeProblem,conflict,interlock
} from './model.mjs';
import { makeAlarm } from './seed.mjs';
import { inventory,transfer } from './inventory.mjs';

const actions={
  role:'切换演示角色',createTask:'创建任务',editTask:'编辑任务',reorderTask:'调整顺序',dispatch:'派发任务',
  accept:'接收任务',start:'开始执行',pause:'暂停任务',resume:'恢复任务',cancel:'取消任务',abort:'异常结束',complete:'计量完成',
  control:'设备操作',stock:'库存变动',savePile:'维护料堆',saveMaterial:'维护物料',alarm:'报警处理',
};
const access={
  role:[1,2,3,4],createTask:[1],editTask:[1],reorderTask:[1],dispatch:[1],
  accept:[1,2],start:[1,2],pause:[1,2],resume:[1,2],cancel:[1],abort:[1,2],complete:[1,2],
  stock:[1],savePile:[],saveMaterial:[],alarm:[1,2,3],control:[2,3]
};
const confirmed=new Set(['dispatch','start','cancel','abort','complete','resume','stock','control','saveMaterial','savePile']);
const commands=['接管','交回','切换模式','急停','复位','模拟故障','排除故障','模拟超时','检修','结束检修'];

export function context(a,role,now) {
  const action=a.action==='control' && commands.includes(a.command)?a.command:
    typeof a.action==='string' && Object.hasOwn(actions,a.action)?actions[a.action]:'未知指令';
  const target=typeof (a.id??a.pileId)==='string'?(a.id??a.pileId).slice(0,64).replace(/[<>\x00-\x1f]/g,''):'系统';
  return {now,user:users[roles.indexOf(role)],role,action,target,detail:'',result:'成功',nextRole:role};
}

export function audit(ctx,error) {
  const {now:time,user,role,action,target}=ctx;
  return {id:key('J'),time,user,role,action,target,result:error?'拒绝':ctx.result,detail:error||ctx.detail||action};
}

function changeStatus(s,c,status,now) {
  if(c.status===status) return;
  const last=s.segments.find(v=>v.craneId===c.id && v.end===null);
  if(last) last.end=now;
  s.segments.push({id:key('S'),craneId:c.id,status,start:now,end:null,taskId:c.taskId});
  c.status=status;
}

function freeze(s,t,c,now) {
  const current=taskAt(t,now);
  const {x,z,load,grab}=craneAt(c,t,now);
  Object.assign(c,{x,z,load,grab,direction:'静止',speed:0});
  Object.assign(t,{runSeconds:current.runSeconds,progress:current.progress,runAt:null});
}

function suspend(s,c,ctx,why) {
  const t=s.tasks.find(t=>t.id===c.taskId);
  if(t?.status==='执行中') {
    freeze(s,t,c,ctx.now);
    t.status='已暂停';
    t.reason=why;
    t.history.push(record(ctx.now,ctx.user,'暂停任务，'+why));
    changeStatus(s,c,'待机',ctx.now);
  }
}

function release(s,t,c,ctx,status,why) {
  if(c){
    if(t.runAt) freeze(s,t,c,ctx.now);
    Object.assign(c,{taskId:'',load:0,grab:'张开',direction:'静止',speed:0});
    if(!['故障','急停','检修'].includes(c.status)) changeStatus(s,c,'空闲',ctx.now);
  }
  Object.assign(t,{status,endedAt:ctx.now,reason:why});
}

function queue(s,t){
  // 将新任务插到首个优先级较低的条目前，不改动原有条目的人工顺序。
  const entries=s.tasks.filter(v=>v.status==='排队中' && v!==t).sort((a,b)=>a.order-b.order);
  const i=entries.findIndex(v=>compareQueue(t,v)<0);
  entries.splice(i===-1?entries.length:i,0,t);
  entries.forEach((v,i)=>v.order=i+1);
}

function taskFields(s,a) {
  const type=option(a.type,types,'作业类型'),priority=option(a.priority,priorities,'任务优先级');
  const quantity=value(a.quantity,'计划数量');
  check(typeof a.planAt==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(a.planAt) && Number.isFinite(Date.parse(a.planAt)),'请填写有效的计划时间');
  const next={type,priority,quantity,planAt:iso(Date.parse(a.planAt)),from:a.from,to:a.to,material:a.material};
  const problem=routeProblem(s,next);
  check(!problem,problem);
  return next;
}
function taskDescription(t) {
  return `${t.type} ${t.from} → ${t.to}，${t.material} ${t.quantity} t，优先级${t.priority}，计划 ${new Date(t.planAt).toLocaleString('zh-CN',{hour12:false})}`;
}
function taskAction(s,ctx,a){
  const {now,user}=ctx;
  if(a.action==='createTask' || a.action==='editTask'){
    const data=taskFields(s,a);
    let t;
    if(a.action==='createTask'){
      const id='T-'+(1001+s.tasks.length);
      t={id,status:'排队中',actual:0,createdAt:now,startedAt:null,endedAt:null,craneId:'',progress:0,runSeconds:0,runAt:null,cycleSeconds:0,reason:'',history:[]};
      s.tasks.push(t);
      ctx.target=id;
    } else {
      t=row(s.tasks,a.id,'任务');
      check(t.status==='排队中','仅允许编辑排队中的任务');
      ctx.detail=taskDescription(t)+' → ';
    }
    Object.assign(t,data);
    ctx.detail+=taskDescription(t);
    t.history.push(record(now,user,ctx.action+'，'+ctx.detail));
    queue(s,t);
    return;
  }
  const t=row(s.tasks,a.id,'任务');
  const states={
    reorderTask:['排队中'],dispatch:['排队中'],accept:['已派发'],start:['已接收'],pause:['执行中'],resume:['已暂停'],
    cancel:['排队中','已派发','已接收','已暂停','执行中'],abort:['已派发','已接收','执行中','已暂停'],complete:['执行中']
  };
  check(states[a.action]?.includes(t.status),'任务处于“'+t.status+'”，不能'+ctx.action,409);
  const c=a.action==='dispatch'?row(s.cranes,a.craneId,'天车'):t.craneId?row(s.cranes,t.craneId,'天车'):null;
  if(['dispatch','accept','start','resume','complete'].includes(a.action)) {
    const problem=conflict(s,c,t,a.action==='complete'?value(a.actual,'确认吨数'):t.quantity);
    check(!problem,problem,409);
  }
  const reason=word(a.reason??'','原因',200,a.action!=='abort');
  switch(a.action){
    case 'reorderTask': {
      const q=s.tasks.filter(v=>v.status==='排队中').sort((a,b)=>a.order-b.order);
      const step=option(a.direction,['up','down'],'排序方向')==='up'?-1:1;
      const other=q[q.indexOf(t)+step];
      check(other,'已到队列边界');
      const prior=t.order;
      [t.order,other.order]=[other.order,t.order];
      ctx.detail=`队列位置 ${prior} → ${t.order}`;
      other.history.push(record(now,user,'队列位置调整至 '+other.order));
      break;
    }
    case 'dispatch':
      c.taskId=t.id;
      t.status='已派发';
      t.craneId=c.id;
      changeStatus(s,c,'待机',now);
      ctx.detail='已分配至 '+c.id;
      break;
    case 'accept':
      t.status='已接收';
      ctx.detail='已接收 '+c.id+' 的任务';
      break;
    case 'start':
    case 'resume':
      t.startedAt ||= now;
      t.runAt=now;
      t.status='执行中';
      t.reason='';
      t.cycleSeconds ||= Math.ceil(t.quantity/c.capacity)*60;
      changeStatus(s,c,'运行中',now);
      ctx.detail='通过仿真条件检查，设备 '+c.id;
      break;
    case 'pause':
      ctx.detail=reason||'人工暂停';
      suspend(s,c,ctx,ctx.detail);
      return;
    case 'cancel':
    case 'abort':
      ctx.detail=reason||'人工取消';
      release(s,t,c,ctx,a.action==='cancel'?'已取消':'异常结束',ctx.detail);
      if(a.action==='abort'){
        s.alarms.push(makeAlarm({time:now,category:'控制异常',level:'重要',title:'任务异常结束',craneId:c.id,pileId:t.from,impact:t.id+' 已中止，未记账',advice:'复核任务和计量结果。原因 '+reason}));
      }
      break;
    case 'complete': {
      const amount=value(a.actual,'确认吨数');
      check(!s.ledger.some(l=>l.taskId===t.id),'该任务已经记账',409);
      transfer(s,ctx,t.from,t.to,amount,'任务计量完成',t.id);
      release(s,t,c,ctx,'已完成','');
      t.actual=amount;
      t.progress=100;
      ctx.detail=`${t.from} → ${t.to}，计划 ${t.quantity} t，确认 ${amount} t`;
      break;
    }
  }
  t.history.push(record(now,user,ctx.action+'，'+ctx.detail));
}

function clearCause(s,c,ctx,source) {
  for(const entry of s.alarms.filter(a=>a.source===source && a.craneId===c.id && !a.recoveredAt)){
    entry.recoveredAt=ctx.now;
    entry.history.push(record(ctx.now,ctx.user,'触发条件已解除，等待人工复归'));
  }
}

function control(s,ctx,a){
  const c=row(s.cranes,a.id,'天车');
  const {now}=ctx;
  const cmd=option(a.command,commands,'仿真指令');
  ctx.action=cmd;
  const allowed=['模拟故障','排除故障','检修','结束检修'].includes(cmd)?[0,3]:cmd==='复位'?[0,2,3]:[0,2];
  check(allowed.includes(roles.indexOf(ctx.role)),'当前角色无此设备操作权限',403);
  const task=s.tasks.find(t=>t.id===c.taskId);
  function raise(title,source,level,category,advice) {
    s.alarms.push(makeAlarm({time:now,title,source,level,category,advice,craneId:c.id,pileId:task?.from||'',impact:task?'关联任务 '+task.id+' 需人工复核':c.name+' 需人工复核'}));
  }
  switch(cmd){
    case '接管':
      check(c.owner==='现场','已处于远程操作');
      check(!c.fault && !['急停','检修','运行中'].includes(c.status),'设备状态不允许接管');
      c.owner=c.mode='远程';
      ctx.detail='经仿真确认，操作权由现场转至远程';
      break;
    case '交回':
      check(c.owner==='远程','操作权已在现场');
      suspend(s,c,ctx,'现场优先，已交回操作权');
      c.owner=c.mode='现场';
      ctx.detail='已交回现场操作权';
      break;
    case '切换模式': {
      const next=option(a.mode,modes,'操作模式');
      check(c.mode!==next,'当前已是该模式');
      if(next==='现场'){
        suspend(s,c,ctx,'现场优先，切换至现场');
        c.owner='现场';
      } else {
        check(!interlock(c),interlock(c));
        check(c.status!=='运行中','请先暂停运行中的任务');
      }
      ctx.detail=c.mode+' → '+next;
      c.mode=next;
      break;
    }
    case '模拟故障': {
      check(!c.fault && !['急停','检修'].includes(c.status),'请先解除现有异常或检修状态');
      const fault=option(a.fault??'通信中断',faults,'故障类型');
      suspend(s,c,ctx,fault);
      c.fault=fault;
      const field=['online','limit','weighing','video','positioning','drive','locked'][faults.indexOf(fault)];
      c[field]=['limit','locked'].includes(field);
      changeStatus(s,c,'故障',now);
      const category=['通信异常','限位安全','设备故障','视频异常','设备故障','设备故障','限位安全'][faults.indexOf(fault)];
      raise(fault,'fault',category==='限位安全'?'紧急':'重要',category,'核实故障原因，排除故障后手动复归');
      ctx.detail='仿真注入 '+fault;
      break;
    }
    case '排除故障':
      check(c.fault && c.status==='故障','请先复位急停，或检查是否存在故障');
      ctx.detail=c.fault+'已排除，未自动恢复任务';
      Object.assign(c,{online:true,limit:false,positioning:true,weighing:true,video:true,drive:true,locked:false,fault:''});
      changeStatus(s,c,c.taskId?'待机':'空闲',now);
      clearCause(s,c,ctx,'fault');
      break;
    case '急停':
      check(c.status!=='急停','仿真急停已生效');
      c.wasMaintenance=c.status==='检修';
      suspend(s,c,ctx,'仿真急停');
      changeStatus(s,c,'急停',now);
      raise('仿真急停','estop','紧急','限位安全','核实异常后执行仿真复位，任务须单独恢复');
      ctx.detail='仿真急停已生效，无真实设备输出';
      break;
    case '复位':
      check(c.status==='急停','设备未处于仿真急停');
      changeStatus(s,c,c.wasMaintenance?'检修':c.fault?'故障':c.taskId?'待机':'空闲',now);
      c.wasMaintenance=false;
      clearCause(s,c,ctx,'estop');
      ctx.detail='仿真急停复位，未自动恢复任务';
      break;
    case '模拟超时':
      check(!interlock(c),interlock(c));
      suspend(s,c,ctx,'仿真指令超时');
      raise('控制指令超时','timeout','重要','控制异常','确认当前任务与设备状态，核实后手动恢复');
      ctx.result='超时';
      ctx.detail='模拟反馈超时，指令已中止，未重试';
      break;
    case '检修':
      check(!c.taskId && c.status==='空闲','仅空闲设备可进入检修');
      changeStatus(s,c,'检修',now);
      ctx.detail='设备进入检修，停止参与调度';
      break;
    case '结束检修':
      check(c.status==='检修','设备未处于检修状态');
      changeStatus(s,c,'空闲',now);
      ctx.detail='检修结束，设备恢复空闲';
      break;
  }
}

function processAlarm(s,ctx,a){
  const alert=row(s.alarms,a.id,'报警');
  const op=option(a.op,['确认','转派','备注','复归','关闭'],'报警操作');
  ctx.action=op+'报警';
  check(alert.status!=='已关闭','报警已关闭',409);
  const note=word(a.note??'','备注',200,op!=='备注');
  switch(op){
    case '确认':
      check(alert.status==='待确认','该报警已确认',409);
      alert.status='处理中';
      alert.ackAt=ctx.now;
      alert.assignee ||= ctx.user;
      break;
    case '转派':
      alert.assignee=word(a.assignee,'接收人',32);
      ctx.detail='转派给 '+alert.assignee;
      break;
    case '复归':
      check(alert.status==='处理中','请先确认报警',409);
      check(!['stock','fault','estop'].includes(alert.source) || alert.recoveredAt,'触发条件未消除，暂不能复归',409);
      alert.status='已复归';
      alert.resetAt=ctx.now;
      break;
    case '关闭':
      check(alert.status==='已复归','请先复归报警',409);
      alert.status='已关闭';
      alert.closedAt=ctx.now;
      break;
  }
  ctx.detail=[ctx.detail||ctx.action,note].filter(Boolean).join('，');
  alert.history.push(record(ctx.now,ctx.user,ctx.detail));
}

export function execute(s,ctx,a) {
  const {action}=a;
  check(typeof action==='string' && Object.hasOwn(access,action),'不支持的操作');
  const index=roles.indexOf(ctx.role);
  check(index===0 || access[action].includes(index),'当前角色无此操作权限',403);
  if(confirmed.has(action)) check(a.confirm===true,'请先确认该操作');
  if(action!=='role' && a.revision!==undefined) check(a.revision===s.revision,'数据已更新，请刷新后重新核对',409);
  switch(action) {
    case 'role':
      ctx.nextRole=option(a.role,roles,'角色');
      ctx.detail=ctx.role+' → '+ctx.nextRole;
      return;
    case 'control': return control(s,ctx,a);
    case 'alarm': return processAlarm(s,ctx,a);
    case 'stock':
    case 'saveMaterial':
    case 'savePile': return inventory(s,ctx,a);
    default: return taskAction(s,ctx,a);
  }
}
