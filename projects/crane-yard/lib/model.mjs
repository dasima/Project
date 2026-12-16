import { randomUUID } from 'node:crypto';

export const roles = ['系统管理员','生产调度员','远程操作员','设备维护人员','管理人员'];
export const users = ['陈明','王磊','李航','周工','刘敏'];
export const modes = ['现场','远程','半自动','自动'];
export const types = ['取料','转运','落料','归堆'];
export const priorities = ['高','中','低'];
export const faults = ['通信中断','限位触发','称重异常','视频中断','定位异常','驱动故障','设备互锁'];
export const active = ['执行中','已暂停','已接收','已派发'];
export const iso = ms => new Date(ms).toISOString();
export const seconds = (a,b) => Math.max(0, Math.floor((Date.parse(b)-Date.parse(a))/1000));
export const tons = n => Math.round(n*1000)/1000;
export const key = prefix => prefix+'-'+randomUUID().replaceAll('-','').slice(0,12).toUpperCase();
export const point = id => ({x:(Number(id[1])-0.5)/3,z:id[0]==='A' ? 0.25 : 0.75});
export const warning = p => p.stock<p.min?'低于下限':p.stock>p.max?'超过上限':'';
export const record = (time,user,text) => ({time,user,text});

export class Rejected extends Error {
  constructor(message, status=400) {
    super(message);
    this.status=status;
  }
}
export function check(condition,message,code) {
  if(!condition) throw new Rejected(message,code);
}
export function row(list,id,label) {
  const result=list.find(x=>x.id===id);
  check(result, label+'不存在',404);
  return result;
}
export function value(raw,label,zero=false,negative=false) {
  check(typeof raw==='number' || (typeof raw==='string' && /^-?\d+(\.\d{1,3})?$/.test(raw.trim())),label+'应为数字，最多保留三位小数');
  const n=Number(raw);
  check(Number.isFinite(n) && Math.abs(n)<=1e7 && tons(n)===n,label+'应在一千万吨以内，最多保留三位小数');
  check(negative || n>=0,label+'不能为负数');
  check(zero || n!==0,label+'不能为零');
  return n;
}
export function word(raw,label,max=80,blank=false) {
  check(typeof raw==='string' && (blank || raw.trim()) && raw.trim().length<=max, label+'请填写 1 至 '+max+' 个字符');
  check(!/[<>\x00-\x1f]/.test(raw),label+'含不支持的字符');
  return raw.trim();
}
export function option(raw,set,label) {
  check(set.includes(raw),label+'无效');
  return raw;
}

// 随时间计算画面中的位置。只有人工计量完成才会发生库存变动。
export function taskAt(task,now) {
  const {runAt, cycleSeconds, ...t}=task;
  if(runAt) {
    t.runSeconds+=seconds(runAt,now);
    t.progress=Math.min(99,Math.floor(t.runSeconds*100/cycleSeconds));
  }
  t.waitSeconds=seconds(t.createdAt,t.startedAt || t.endedAt || now);
  return t;
}
export function craneAt(crane,task,now) {
  const c={...crane};
  if(!task) return c;
  const t=taskAt(task,now);
  c.progress=t.progress;
  if(t.status!=='执行中') return c;
  const from=point(t.from), to=point(t.to);
  const elapsed=t.runSeconds;
  const cycle=(elapsed%60)/60;
  const moving=cycle>0.1 && cycle<0.45 || cycle>0.6 && cycle<0.95;
  const travel=Math.max(0,Math.min(1,(Math.min(cycle-0.1,0.95-cycle))/0.35));
  const loaded=cycle>0.08&&cycle<0.56;
  c.x=tons(from.x + (to.x-from.x)*travel);
  c.z=tons(from.z + (to.z-from.z)*travel);
  c.speed=moving?1.2:0;
  c.load=loaded?tons(Math.min(c.capacity,t.quantity)):0;
  c.direction=moving ? (loaded?'前往 '+t.to:'返回 '+t.from) : (cycle<0.45 || cycle>=0.95?'取料':'落料');
  c.grab=loaded?'闭合':'张开';
  return c;
}
export function taskPriority(t) {
  return [priorities.indexOf(t.priority), Date.parse(t.planAt)];
}
export function compareQueue(a,b) {
  const [ap,at]=taskPriority(a), [bp,bt]=taskPriority(b);
  return ap-bp||at-bt||Date.parse(a.createdAt)-Date.parse(b.createdAt);
}
export function routeProblem(s,t,amount=t.quantity) {
  const a=row(s.piles,t.from,'来源料堆'), b=row(s.piles,t.to,'目标料堆');
  if(a.id===b.id) return '来源和目标不能相同';
  if(!a.enabled || !b.enabled) return '作业区已禁用';
  if(!s.materials.some(m=>m.name===t.material && m.enabled)) return '物料不存在或已停用';
  if(a.material!==t.material || b.material!==t.material) return '来源和目标料堆必须属于同一物料';
  if(a.stock<amount) return '来源库存不足';
  if(tons(b.stock+amount)>b.capacity) return '目标料堆容量不足';
  return '';
}
export function interlock(c) {
  if(c.fault || ['检修','急停','故障'].includes(c.status)) return '设备处于'+(c.fault || c.status)+'状态';
  if(!c.drive || !c.online || !c.positioning || !c.weighing || !c.video || c.limit || c.locked) return '设备存在异常或安全互锁';
  if(c.owner!=='远程' || c.mode==='现场') return '现场持有操作权，请先确认接管';
  return '';
}
export function conflict(s,c,t,amount=t.quantity) {
  if(c.taskId && c.taskId!==t.id) return '已占用，关联任务 '+c.taskId;
  const reason=interlock(c) || routeProblem(s,t,amount);
  if(reason) return reason;
  const left=Math.min(point(t.from).x,point(t.to).x), right=Math.max(point(t.from).x,point(t.to).x);
  for(const other of s.tasks) {
    if(other.id===t.id || !active.includes(other.status)) continue;
    if([other.from,other.to].some(id=>id===t.from || id===t.to)) return '作业区被占用，关联任务 '+other.id;
    // 共轨模型中禁止活动任务的桥架区间重叠或交换相对顺序。
    const oLeft=Math.min(point(other.from).x,point(other.to).x), oRight=Math.max(point(other.from).x,point(other.to).x);
    if(c.id<other.craneId ? right>=oLeft : left<=oRight) return '与 '+other.craneId+' 的仿真作业通道冲突';
  }
  // 空闲、故障和检修天车也占用轨道。以演示列距的约四分之一作为仿真间隔。
  for(const other of s.cranes) {
    if(other.id===c.id || other.taskId) continue;
    if(c.id<other.id ? right>=other.x-0.08 : left<=other.x+0.08) return '与 '+other.id+' 的停放位置冲突';
  }
  return '';
}
export function recommend(s,t) {
  return s.cranes.map(c=>{
    const reason=conflict(s,c,t);
    const trips=Math.ceil(t.quantity/c.capacity);
    const distance=Math.hypot(c.x-point(t.from).x,c.z-point(t.from).z);
    return {craneId:c.id,ok:!reason,reason:reason||'可派发，预计 '+trips+' 斗',score:trips+distance*4};
  }).sort((a,b)=>Number(b.ok)-Number(a.ok)||a.score-b.score)
    .map(({score,...v})=>v);
}
export function frame(s,now) {
  const cranes=s.cranes.map(c=>{
    const {id,name,status,x,z,mode,progress,taskId}=craneAt(c,s.tasks.find(t=>t.id===c.taskId),now);
    return {id,name,status,x,z,mode,progress,taskId};
  });
  const piles=s.piles.map(({id,name,material,stock,capacity,enabled,warning})=>({id,name,material,stock,capacity,enabled,warning}));
  return {time:now,cranes,piles};
}
export function project(s,now,role,snapshots) {
  const tasks=s.tasks.map(t=>({...taskAt(t,now),recommendations:t.status==='排队中'?recommend(s,t):[]}));
  const tier=t=>active.includes(t.status)?0:t.status==='排队中'?1:2;
  tasks.sort((a,b)=>tier(a)-tier(b)||(tier(a)===1?a.order-b.order:Date.parse(b.createdAt)-Date.parse(a.createdAt)));
  const cranes=s.cranes.map(c=>craneAt(c,s.tasks.find(t=>t.id===c.taskId),now));
  const segments=s.segments.map(v=>({...v,end:v.end||now}));
  const byTime=(a,b)=>Date.parse(b.time)-Date.parse(a.time);
  return {
    now,role,roles,user:users[roles.indexOf(role)],revision:s.revision,simulation:true,
    piles:s.piles,materials:s.materials,cranes,tasks,segments,
    alarms:[...s.alarms].sort(byTime),ledger:[...s.ledger].sort(byTime),logs:[...s.logs].sort(byTime),
    snapshots:[...snapshots,frame(s,now)]
  };
}
