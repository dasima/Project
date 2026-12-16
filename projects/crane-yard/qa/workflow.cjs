// 可选浏览器验收。使用独立的内存数据库和临时端口，不碰运行库。
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright')
const assert=require("node:assert/strict")
const {join}=require("node:path")
;(async()=>{
const {buildServer}=await import('../server.mjs')
const srv=buildServer({path:':memory:'})
await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve))
let browser
try {
 browser=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined,headless:true})
 const page=await browser.newPage({viewport:{width:1500,height:980}})
 page.setDefaultTimeout(5000)
 const errs=[]
 page.on('pageerror', e=>{errs.push(e); console.error(e)})
 page.on('console',m=>{if(m.type()==='error'&&!m.text().includes('409'))console.error('console:',m.text())})
 const url='http://127.0.0.1:'+srv.address().port
 const wait=ms=>page.waitForTimeout(ms)
 const go=async k=>{await page.goto(url+'/#'+k);await wait(380)}
 const shot=async k=>{await page.screenshot({path:join(require('os').tmpdir(),'crane-qa-'+k+'.png'),fullPage:true})}
 const info=()=>page.evaluate(()=>({h:document.body.scrollHeight,w:document.body.scrollWidth,title:document.title,display:document.querySelector('#main').innerText.slice(0,80)}))
 await go('home');await page.waitForSelector('#yard canvas')
 const q=(a,id)=>page.locator('[data-act="'+a+'"]'+(id?'[data-id="'+id+'"]':'')).first()
const click=async(a,id)=>q(a,id).click()
const field=n=>page.locator('#entry [name="'+n+'"]')
const submit=async(error='')=>{
 const [response]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/action'),{timeout:4000}),page.locator('#submit').click()])
 const data=await response.json()
 if(error){assert.match(data.error,new RegExp(error));await page.waitForSelector('#formError:not([hidden])')}
 else assert.ok(response.ok(),JSON.stringify(data.error))
 await wait(100)
 return data
}
const cmd=async(k)=>{await click('cmd',k);return submit()}
const state=async()=>await (await page.request.get(url+'/api/state')).json()
await page.selectOption('[name="focus"]','A区');await click('history');assert.ok(await page.locator('#queue').evaluate(e=>e.inert));await click('play');await wait(850);assert.ok(+await page.locator('[name="seek"]').inputValue()>0);await click('live')
await page.selectOption('[name="focus"]','C02');await click('view','home');await click('labels');await click('labels')
await click('expand');await page.keyboard.press('Escape');assert.equal(await page.locator('.enlarged').count(),0)
console.log('3D & playback passed')
await click('new');await field('quantity').fill('10.5');await shot('new');let data=await submit();const id=data.tasks.find(t=>t.quantity===10.5).id
await go('tasks')
await click('task',id);await page.locator('dialog [data-act="edit"]').click();await field('priority').selectOption('高');await submit()
await click('dispatch',id);await shot('dispatch');data=await submit()
for(const action of ['accept','start','pause','resume']){await click(action,id);data=await submit()}
await click('task',id);await page.locator('dialog [data-act="complete"]').click();await field('actual').fill('8.75');data=await submit()
assert.equal(data.ledger.filter(l=>l.taskId===id).length,2)
assert.equal(data.piles.find(p=>p.id==='B3').stock,1758.75)
console.log('task & ledger passed')
await go('monitor')
data=await cmd('模拟故障');assert.equal(data.cranes[0].online,false);assert.equal(data.tasks.find(t=>t.id==='T-1057').status,'已暂停')
const alarmId=data.alarms[0].id
await go('alarms');await click('alarm',alarmId);await submit()
await click('alarm',alarmId);await submit('触发条件');await click('close')
await go('monitor');data=await cmd('排除故障')
assert.equal(data.tasks.find(t=>t.id==='T-1057').status,'已暂停')
await go('alarms');await click('alarm',alarmId);await submit();await page.waitForSelector('#entry select[name="op"]');data=await submit()
assert.equal(data.alarms.find(a=>a.id===alarmId).status,'已关闭')
await go('monitor');await click('resume','T-1057');await submit();await cmd('急停');await cmd('复位');await cmd('交回');await cmd('接管');await cmd('切换模式')
console.log('monitor, alarm & recovery passed')
await go('stock');await click('move','B2');await field('quantity').fill('26');await field('note').fill('补充入库');data=await submit()
assert.equal(data.piles[4].stock,511)
await click('move','B2');await field('type').selectOption('盘点');await field('quantity').fill('504.15');await field('note').fill('复核实盘');data=await submit();assert.equal(data.ledger[0].delta,-6.85)
await click('pile','B2');await click('savePile','B2');await field('min').fill('480');await submit()
await click('tab','materials');await click('saveMaterial');await field('id').fill('M111');await field('name').fill('试验物料');await field('spec').fill('常规规格');await submit()
await click('tab','ledger');await page.selectOption('#main [name="pileId"]','B2')
assert.ok((await page.locator('tbody').innerText()).includes('复核实盘'))
for(const k of ['stock/ledger','reports','tasks','logs','alarms']){
 await go(k)
 if(k==='reports'){await click('tab','custom');await page.selectOption('#main [name="material"]','焦炭')}
 const [download]=await Promise.all([page.waitForEvent('download'),click('export')])
 assert.ok((await require('fs').promises.readFile(await download.path())).length>50)
}
console.log('stock, master data, reports & CSV passed')
await click('profile');await page.locator('input[value="管理人员"]').check();data=await submit()
assert.equal(data.role,'管理人员')
await go('tasks');assert.equal(await q('new').count(),0)
await go('monitor');assert.equal(await q('cmd').count(),0)
console.log('role checks passed')
assert.equal(errs.length,0)
}finally{await browser?.close();srv.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
