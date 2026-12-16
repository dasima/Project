import test from 'node:test'
import assert from 'node:assert/strict'
import {Yard} from '../lib/store.mjs'
import {report} from '../public/report.js'
import {ymd} from '../public/ui.js'

const now=new Date(2026,11,15,12,30)
const day=ymd(now), all={since:'2026-12-06',until:day}
function withSeed(t){
 const y=new Yard(':memory:',()=>now.getTime())
 t.after(()=>y.close())
 return y.get()
}
const metric=(data,k)=>data.rows.find(r=>r[0]===k)
test('报表独立核对完成量、转堆量、净变动和区域分摊',t=>{
 const s=withSeed(t),data=report(s,all)
 assert.equal(metric(data,'创建任务')[1],60)
 assert.equal(metric(data,'其中已完成')[1],53)
 assert.equal(metric(data,'确认作业量')[1],7097)
 const totals=metric(data,'合计')
 assert.equal(totals[3],7097)
 assert.equal(totals[4],totals[5])
 const subtotal=area=>metric(report(s,{...all,area}),'合计')
 const a=subtotal('A区'),b=subtotal('B区')
 assert.equal(totals[8],a[8]+b[8])
 assert.equal(totals[8],totals[1]-totals[2]+totals[6]+totals[7])
})
test('跨午夜按交集统计运行时长，无观测时不显示虚假利用率',t=>{
 const s=withSeed(t)
 s.segments=[{craneId:'C01',status:'运行中',start:new Date(2026,11,14,23,50).toISOString(),end:new Date(2026,11,15,0,10).toISOString()}]
 for(const d of ['2026-12-14','2026-12-15']){
  const r=report(s,{since:d,until:d,craneId:'C01'})
  assert.equal(metric(r,'01 号天车')[4],600)
  assert.equal(metric(r,'设备利用率')[1],100)
 }
 const noData=report(s,{since:'2026-12-01',until:'2026-12-02'})
 assert.equal(metric(noData,'设备利用率')[1],'无样本')
 assert.equal(metric(noData,'完成率')[1],'无样本')
})
