(function(){
 const test=require('node:test'),assert=require('node:assert/strict');
 const {run,parseImport,hasCopyrightClue}=require('./workflow.js');
 const lib=[{title:'春日外婆家',aliases:['又是春日'],synopsis:'摄影师回乡继承外婆的老店',status:'protected',source:'模拟提示已开启版权保护'}];
 test('空剧库只报告待核实',()=>{
   assert.equal(run([],'春日外婆家','title').summary.label,'待核实');
 });
 test('部分命中和剧情匹配都不转移候选的保护状态',()=>{
   assert.equal(run(lib,'春日','title').summary.label,'仅有近似剧名');
   assert.equal(run(lib,'摄影师回乡继承外婆的老店','synopsis').summary.label,'相似剧情');
 });
 test('别名精确命中并提示冲突',()=>{
   const data=lib.concat([{...lib[0],title:'又是春日',aliases:[],status:'unprotected'}]);
   const r=run(data,'《又是春日》','title');
   assert.equal(r.summary.label,'同名记录有冲突');
   assert.equal(r.count,2);
 });
 test('审核备注包含版权只作为线索',()=>{
   const pending={...lib[0],status:'unknown',source:'请提交著作权证明'};
   assert.ok(hasCopyrightClue(pending));
   assert.equal(run([pending],pending.title,'title').summary.label,'有版权相关提示，待核实');
 });
 test('批量同名计算、去重和查询上限',()=>{
   const r=run(lib,'又是春日\n春日\n春日\n远方小镇','batch');
   assert.equal(r.count,1);
   assert.equal(r.rows.length,3);
   assert.equal(r.rows[2].summary.label,'待核实');
   assert.throws(()=>run(lib,Array.from({length:101},(_,i)=>i).join('\n'),'batch'));
   assert.throws(()=>run(lib,'无','synopsis'));
 });
 test('微信列表导入排除临时链接、保护申请及审核结果',()=>{
   const r=parseImport(JSON.stringify({errcode:0,drama_info_list:[{name:'剧甲',drama_id:345,description:'剧情',producer:'制作方',status:0,cover_url:'https://invalid.invalid/temp',copyright:{apply_for_copyright_protection:1},audit_detail:{status:3}}]}));
   assert.deepEqual(r.errors,[]);
   assert.equal(r.records[0].status,'unknown');
   assert.equal(r.records[0].owner,'制作方');
   assert.ok(!JSON.stringify(r.records).includes('https://'));
   assert.equal(parseImport('{"errcode":40014,"errmsg":"bad"}').errors.length,1);
 });
})();
