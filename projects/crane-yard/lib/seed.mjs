import { iso, frame, warning, record, key, types, roles, users, seconds, tons } from './model.mjs';

const minute=60_000, hour=60*minute;
const initialPiles=[
  ['A1','1 号矿石堆','铁矿石',3680,5000,800,4500],
  ['A2','2 号焦炭堆','焦炭',2350,3500,600,3200],
  ['A3','3 号石灰石堆','石灰石',2860,4000,650,3600],
  ['B1','4 号矿石堆','铁矿石',2470,4800,800,4400],
  ['B2','5 号焦炭堆','焦炭',485,2800,500,2600],
  ['B3','6 号石灰石堆','石灰石',1750,3600,500,3200],
];

export function makeSeed(at) {
  const now=Date.parse(at);
  const ago=ms=>iso(now-ms);
  const materials=[['M001','铁矿石','块矿 10–30 mm'],['M002','焦炭','冶金焦 25–60 mm'],['M003','石灰石','粒径 20–40 mm']].map(([id,name,spec])=>({id,name,spec,unit:'t',enabled:true}));
  const piles=initialPiles.map(([id,name,material,stock,capacity,min,max])=>{
    const p={id,name,area:id[0]+'区',material,stock,capacity,min,max,enabled:true,updatedAt:''};
    p.warning=warning(p);
    return p;
  });
  const cranes=['C01','C02'].map((id,i)=>({
    id,name:'0'+(i+1)+' 号天车',status:i?'空闲':'运行中',x:i?0.833:0.167,z:i?0.34:0.25,
    mode:i?'远程':'自动',owner:'远程',progress:0,taskId:i?'':'T-1057',capacity:i?12:16,
    load:0,speed:0,direction:'静止',grab:'张开',online:true,limit:false,positioning:true,
    weighing:true,video:true,drive:true,locked:false,camera:'CAM-0'+(i+1)+' 桥架视角',fault:''
  }));
  const tasks=[], ledger=[], segments=[], logs=[], alarms=[];
  const cursors={C01:ago(168*hour),C02:ago(168*hour)};
  function section(craneId,status,end,taskId=''){
    if(!end || cursors[craneId]<end) {
      segments.push({id:key('S'),craneId,status,start:cursors[craneId],end,taskId});
      cursors[craneId]=end;
    }
  }
  function addTask(i,bay,amount,when,state,craneId,minutes,options={}) {
    const id='T-'+(1000+i);
    const type=types[i%4], priority=options.priority||['中','中','高','低'][i%4];
    const from=(options.reverse?'B':'A')+bay,to=(options.reverse?'A':'B')+bay;
    const material=materials[bay-1].name;
    const planAt=iso(when), createdAt=iso(Math.min(now-60000,when-(7+i%13)*minute));
    const startedAt=craneId?planAt:null, completed=state==='已完成', running=state==='执行中';
    const endedAt=craneId&&!running?iso(when+minutes*minute):null;
    const actual=completed?amount:0, order=options.order||0;
    const reason=state==='异常结束'?'模拟驱动故障，调度中止任务':'';
    const history=[record(createdAt,users[1],'创建'+type+'任务 '+from+' → '+to+'，计划 '+amount+' t')];
    if(craneId){
      history.push(record(iso(when-3*minute),users[1],'派发至 '+craneId),record(iso(when-minute),users[2],'接收任务'),record(startedAt,users[2],'开始执行'));
      section(craneId,'空闲',startedAt);
      section(craneId,'运行中',endedAt,id);
      if(endedAt){
        history.push(record(endedAt,users[2],completed?'计量完成 '+actual+' t':reason));
        if(!completed) section(craneId,'故障',iso(Date.parse(endedAt)+18*minute));
        else {
          for(const [pileId,delta] of [[from,-amount],[to,amount]]) {
            ledger.push({id:key('L'),time:endedAt,type:'转堆',pileId,material,delta,taskId:id,user:users[2],note:'任务计量完成'});
          }
        }
      }
    }
    const runSeconds=endedAt?seconds(startedAt,endedAt):0;
    tasks.push({id,type,from,to,material,quantity:amount,actual,priority,planAt,createdAt,startedAt,endedAt,status:state,craneId,
      progress:completed?100:state==='异常结束'?28:0,order,runSeconds,reason,history,runAt:running?startedAt:null,cycleSeconds:minutes*60});
  }
  for(let i=1;i<=56;i++){
    const end=now-((56-i)*2.95+0.72)*hour;
    const duration=39+(i*7)%49;
    const aborted=[10,26,49].includes(i);
    addTask(i,(i+1)%3+1,78+(i*23)%110,end-duration*minute,aborted?'异常结束':'已完成',i%2?'C01':'C02',duration,{reverse:Math.floor((i-1)/3)%2===1});
    if(aborted){
      const t=tasks.at(-1);
      const time=t.endedAt;
      alarms.push(makeAlarm({title:'驱动故障',category:'设备故障',time,craneId:t.craneId,pileId:t.from,level:'重要',impact:'当前作业中止',advice:'核查驱动反馈并联系维护人员'},18));
    }
  }
  addTask(57,1,240,now-697000,'执行中','C01',20,{priority:'高'});
  section('C02','空闲',null);
  addTask(58,3,156,now+8*minute,'排队中','',0,{priority:'高',order:1});
  addTask(59,2,120,now+23*minute,'排队中','',0,{priority:'中',order:2});
  addTask(60,1,180,now+42*minute,'排队中','',0,{priority:'低',order:3});
  // 由当前实盘量逆推演示期初结存，确保各条流水的前后余额连续。
  for(let i=0;i<14;i++) {
    const pile=piles[(i*5)%6];
    const type=['入库','出库','盘点','调整'][i%4];
    const delta=[80+i,-60-i,-3.5,4][i%4];
    ledger.push({id:key('L'),time:ago((i*12+0.34)*hour),type,pileId:pile.id,material:pile.material,delta,taskId:'',user:users[1],note:type==='盘点'?'抽盘差异':'班次'+type});
  }
  ledger.sort((a,b)=>Date.parse(b.time)-Date.parse(a.time));
  for(const p of piles){
    let balance=p.stock;
    for(const e of ledger.filter(e=>e.pileId===p.id)){
      p.updatedAt ||= e.time;
      e.after=balance;
      e.before=balance=tons(balance-e.delta);
    }
  }
  const examples=[
    ['通信延迟','通信异常','一般','C01','A1','遥测刷新延后','检查仿真链路状态'],
    ['视频画面丢帧','视频异常','提示','C02','A3','桥架画面短暂卡顿','复查视频通道'],
    ['称重数据波动','设备故障','重要','C01','B1','需复核计量数据','核对称重校准记录'],
    ['库存接近下限','库存异常','一般','','B2','焦炭可用量偏低','核对可用量并安排补料'],
    ['模拟限位触发','限位安全','紧急','C02','B3','中止当前仿真动作','联系维护人员核实现场条件']
  ];
  for(let i=0;i<17;i++){
    const [title,category,level,craneId,pileId,impact,advice]=examples[i%examples.length];
    alarms.push(makeAlarm({title,category,level,craneId,pileId,impact,advice,time:ago((i*9.4+1.5)*hour)},7+i%9));
  }
  alarms.push(
    makeAlarm({title:'焦炭库存低于下限',category:'库存异常',pileId:'B2',time:ago(4*minute),level:'重要',impact:'库存 485 t，下限 500 t',advice:'复核库存并安排向 B2 补料',source:'stock'}),
    makeAlarm({title:'视频画面丢帧',category:'视频异常',craneId:'C02',pileId:'A3',time:ago(9*minute),level:'一般',impact:'桥架画面曾短暂卡顿',advice:'检查视频链路并确认画面恢复'}),
    makeAlarm({title:'通信延迟',category:'通信异常',craneId:'C01',pileId:'A1',time:ago(21*minute),level:'提示',impact:'遥测曾延迟 2 秒',advice:'复核状态更新时间'},0,true)
  );
  for(const t of tasks.slice(-10)){
    for(const h of t.history){
      logs.push({id:key('J'),time:h.time,user:h.user,role:roles[users.indexOf(h.user)],action:h.text.split(' ')[0],target:t.id,result:'成功',detail:h.text});
    }
  }
  logs.push({id:key('J'),time:ago(16*minute),user:users[2],role:roles[2],action:'切换模式',target:'C01',result:'成功',detail:'仿真模式由远程切换为自动'});
  const state={revision:1,piles,cranes,tasks,alarms,ledger,logs,segments,materials};
  const snapshots=Array.from({length:23},(_,i)=>frame(state,ago((23-i)*30000)));
  return {state,snapshots};
}

export function makeAlarm(data,minutes=0,ack=false){
  const {time}=data;
  const ackAt=minutes||ack?iso(Date.parse(time)+90000):null;
  const closedAt=minutes?iso(Date.parse(time)+minutes*60000):null;
  const history=[record(time,'仿真系统','产生报警')];
  if(ackAt) history.push(record(ackAt,users[3],'确认报警'));
  if(closedAt){
    history.push(record(iso(Date.parse(closedAt)-60000),users[3],'复归，异常已消除'),record(closedAt,users[3],'关闭报警'));
  }
  return {
    id:key('AL'),craneId:'',pileId:'',area:data.pileId?data.pileId[0]+'区':'',...data,
    status:closedAt?'已关闭':ackAt?'处理中':'待确认',assignee:ackAt?users[3]:'',ackAt,closedAt,history
  };
}
