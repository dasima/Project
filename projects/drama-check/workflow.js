(function(){
  'use strict';
  const node = typeof module !== 'undefined' && module.exports;
  const records = node ? require('./records.js') : window.DramaRecords;
  const {search} = node ? require('./matcher.js') : window.DramaMatch;
  const compact = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const exact = hit => ['exact','alias'].includes(hit.kind);
  const hasCopyrightClue = record => /版权|著作权/.test(record.source || '');
  function run(library, input, mode) {
    const query = input.trim();
    if (!compact(query)) throw Error(mode === 'synopsis' ? '请先输入剧情简介' : '请先输入剧名');
    if (mode === 'synopsis' && [...compact(query)].length < 4) throw Error('请再补充一些剧情，至少输入 4 个有效字。');
    if (mode === 'batch') {
      const titles = [...new Set(query.split(/\r?\n/).map(t=>t.trim()).filter(Boolean))];
      if (titles.length > 100) throw Error('一次最多查询 100 个不同的剧名，请分批查询。');
      if (titles.some(t => !compact(t) || t.length>160)) throw Error('每行填写一个剧名，不能只有符号或超过 160 个字符。');
      const rows = titles.map(title => {
        const hits = search(library, title, 'title');
        return {title, hits, summary:summary(hits, 'title')};
      });
      return {mode,query,rows,count:rows.filter(r=>r.hits.some(exact)).length};
    }
    const hits = search(library, query, mode);
    return {mode,query,hits,summary:summary(hits, mode),count:hits.length};
  }
  function summary(hits, mode) {
    const names = hits.filter(exact);
    const unresolved = '待核实';
    if (!hits.length) return {label:unresolved,description:'本机剧库没有匹配记录。请向版权方核实，或在小程序后台确认。'};
    if (mode === 'synopsis') return {label:'相似剧情',description:'相似度只衡量文字和情节线索。请核对出品方、角色和具体集数，不能据此认定是同一部剧。'};
    if (!names.length) return {label:'仅有近似剧名',description:'没有完全一致的剧名或别名。下方记录只供比对，目标剧目的保护状态待核实。'};
    const states = new Set(names.map(hit=>hit.record.status));
    if (states.has('protected') && states.has('unprotected')) return {label:'同名记录有冲突',description:'同名或别名记录里同时出现已开启和未开启，请逐条核对版本、主体及核验日期。'};
    const label = states.has('protected') ? '查到“已开启”记录' : states.has('unprotected') ? '查到“未开启”记录' :
      names.some(h=>hasCopyrightClue(h.record)) ? '有版权相关提示，待核实' : unresolved;
    return {label,description:`匹配到 ${names.length} 条同名或别名记录。请核对是否为同一版本，历史记录无法证明当前保护或授权状态。`};
  }
  function parseImport(text) {
    const input = text.replace(/^\ufeff/, '').trimStart();
    if (/^\{/.test(input)) {
      let json;
      try { json = JSON.parse(input); } catch { return records.parse(text); }
      if ('errcode' in json && Number(json.errcode) !== 0) return {records:[],errors:['微信接口返回错误，请确认权限和导出内容。']};
      const list = json.drama_info_list ?? (json.drama_info ? [json.drama_info] : null);
      if (Array.isArray(list)) {
        return records.parse(JSON.stringify(list.map(d=>({
          title:d?.name,synopsis:d?.description||'',owner:d?.producer||'',status:'unknown',
          source:'微信小程序已提审剧目' + (d?.drama_id ? `（剧目 ID ${d.drama_id}）` : ''),
          note:'仅导入基本信息，需核实版权保护状态。'
        }))));
      }
    }
    return records.parse(text);
  }
  const api = {run,parseImport,exact,hasCopyrightClue};
  if (node) module.exports = api;
  else window.DramaFlow = api;
})();
