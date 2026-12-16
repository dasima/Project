import {icon} from './icons.js'
const $ = (s,root=document)=>root.querySelector(s)
const esc = v => String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const num = (v,d=3)=>Number(v||0).toLocaleString('zh-CN',{maximumFractionDigits:d})
const sum=(a,fn)=>a.reduce((n,v)=>n+(+fn(v)||0),0)
const pct=(a,b)=>b?Math.round(a*1000/b)/10:0
const pad=n=>String(n).padStart(2,'0')
function ymd(v=new Date()){const d=new Date(v); return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`}
function tm(v){const d=new Date(v);return v?`${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`:'—'}
function dt(v,full=false){return v?ymd(v).slice(full?0:5)+' '+tm(v):'—'}
function localInput(v=new Date()){return ymd(v)+'T'+tm(v).slice(0,5)}
const dur=s=>{s=Math.round(s||0);return s>=3600?`${Math.floor(s/3600)}时${Math.floor(s%3600/60)}分`:s>=60?`${Math.floor(s/60)}分${s%60}秒`:`${s}秒`}
const colors={运行中:'green',已完成:'green',正常:'green',已接收:'blue',已派发:'blue',执行中:'blue',已复归:'green',成功:'green',空闲:'cyan',处理中:'blue',已暂停:'amber',一般:'amber',重要:'orange',紧急:'red',待确认:'orange',提示:'blue',故障:'red',急停:'red',异常结束:'red',超时:'amber',拒绝:'red',启用:'green',高:'orange',中:'blue',低:'muted',排队中:'muted',检修:'amber'}
const badge=(v,cls=colors[v]||'muted')=>`<span class="badge ${cls}">${esc(v)}</span>`
const btn=(a,t,i='',cls='',id='',title=t)=>`<button type="button" class="btn ${cls}" data-act="${a}" data-id="${esc(id)}" title="${esc(title)}" aria-label="${esc(title)}">${i?icon(i,16):''}${esc(t)}</button>`
const go=(p,t='查看全部')=>`<a class="more" href="#${p}">${t}${icon('ChevronRight',15)}</a>`
const panel=(i,t,body,actions='',cls='')=>`<section class="panel ${cls}"><div class="panel-h"><h2>${icon(i,19)}${t}</h2><div class="row">${actions}</div></div>${body}</section>`
const pageHead=(t,meta,actions='')=>`<div class="pagehead"><div><h1>${t}</h1><p>${meta}</p></div><div class="row">${actions}</div></div>`
const options=(a,val,blank)=> (blank!=null?`<option value="">${esc(blank)}</option>`:'')+a.map(o=>{let [v,l]=Array.isArray(o)?o:[o,o];return `<option value="${esc(v)}" ${v===val?'selected':''}>${esc(l)}</option>`}).join('')
const sel=(name,opts,val,blank,attr='')=>`<select name="${name}" aria-label="${esc(blank||name)}" ${attr}>${options(opts,val,blank)}</select>`
const field=(label,inner,wide=false)=>`<label class="field ${wide?'wide':''}"><span>${esc(label)}</span>${inner}</label>`
const input=(name,value='',type='text',attr='required')=>`<input name="${name}" type="${type}" value="${esc(value)}" ${attr}>`
const table=(cols,rows,empty='暂无符合条件的记录')=>`<div class="tablewrap"><table><thead><tr>${cols.map(c=>`<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.length?rows.map(r=>`<tr>${r.map(v=>`<td>${v}</td>`).join('')}</tr>`).join(''):`<tr><td colspan="${cols.length}" class="empty">${empty}</td></tr>`}</tbody></table></div>`
const facts=rows=>`<dl class="facts">${rows.map(([k,v])=>`<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>`
const timeline=rows=>`<div class="timeline">${rows.slice().reverse().map(r=>`<div><span>${dt(r.time,true)}　${esc(r.user)}</span><p>${esc(r.text)}</p></div>`).join('')||'<p class="sub">暂无记录</p>'}</div>`
const bar=(v,c='blue')=>`<div class="bar ${c}"><i style="width:${Math.min(100,Math.max(0,+v||0))}%"></i></div>`
const complete=t=>['已取消','已完成','异常结束'].includes(t.status)
const active=a=>a.status!=='已关闭'&&a.status!=='已复归'
function csv(title,rows){
 const clean=v=>{let s=String(v??''); if(typeof v==='string'&&/^[\s]*[=+\-@\t\r]/.test(s))s="'"+s;return '"'+s.replaceAll('"','""')+'"'}
 const data=rows.map(r=>r.map(clean).join(',')).join('\r\n')
 const url=URL.createObjectURL(new Blob(['\uFEFF',data],{type:'text/csv;charset=utf-8'}))
 const a=document.createElement('a');a.download=`${title}_${ymd()}.csv`;a.href=url;a.click();setTimeout(()=>URL.revokeObjectURL(url),1200)
}
function spark(data,cls='blue',type='line'){
 const min=Math.min(...data),max=Math.max(...data),id='s'+cls+type
 const xy=data.map((v,i)=>[2+i*90/(data.length-1||1),31-(v-min)/(max-min||1)*25])
 const path='M'+xy.map(p=>p.join(',')).join(' L')
 return `<svg class="spark ${cls}" viewBox="0 0 95 38" aria-hidden="true">${type==='bar'?data.map((v,i)=>`<rect x="${i*13+3}" y="${35-(v/(max||1))*30}" width="8" height="${Math.max(1,v/(max||1)*30)}" rx="1.5" opacity="${i===data.length-1?1:.55}" fill="currentColor"/>`).join(''):`<defs><linearGradient id="${id}" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".35"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs><path d="${path} L92,38 H2Z" fill="url(#${id})"/><path d="${path}" stroke="currentColor" fill="none" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/><circle cx="92" cy="${xy.at(-1)[1]}" r="2.7" fill="currentColor"/>`}</svg>`
}
export {icon,$,esc,num,sum,pct,pad,ymd,tm,dt,localInput,dur,colors,badge,btn,go,panel,pageHead,options,sel,field,input,table,facts,timeline,bar,complete,active,csv,spark}
