import { download } from './raster.mjs';

export function parseCsv(input) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  const text = input.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (inQuotes && text[i + 1] === '"') { field += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (!inQuotes && (c === ',' || c === '\n')) {
      row.push(field.replace(/\r$/, ''));
      field = '';
      if (c === '\n') { rows.push(row); row = []; }
    } else field += c;
  }
  if (inQuotes) throw new Error('CSV 中存在未闭合的引号');
  if (field || row.length) rows.push([...row, field.replace(/\r$/, '')]);
  return rows.filter(cells => cells.some(Boolean));
}

const csvCell = value => '"' + String(value).replaceAll('"', '""') + '"';
const csvRow = values => values.map(csvCell).join(',');

async function api(action, content) {
  const response = await fetch('./api/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fashion-Studio': 'local' }, body: JSON.stringify(content),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || '操作失败');
  return body;
}

export function setupListing($, notice, safe) {
  let batch = null;
  let products = [];
  let busy = false;
  const changed = () => products.some(row => row.skc.trim() && row.skc.trim() !== row.name);
  function buttons() {
    $('scan-folder').disabled = busy;
    $('rename-folders').disabled = busy || !changed();
    $('download-manifest').disabled = busy || !products.length;
  }
  function render() {
    $('listing-summary').textContent = batch ? products.length + ' 件商品 · ' + batch.folder : '等待读取目录';
    $('listing-table').innerHTML = products.length ? '<table><thead><tr><th>商品文件夹</th><th>素材</th><th>平台 SKC</th></tr></thead><tbody>' +
      products.map(({ name, imageCount, skc }, i) => '<tr><td>' + safe(name) + '</td><td>' + imageCount + ' 个</td><td><input aria-label="' +
        safe(name) + ' 的平台 SKC" placeholder="平台生成后填入" data-index="' + i + '" value="' + safe(skc) + '"></td></tr>').join('') + '</tbody></table>' : '';
    buttons();
  }
  async function protectedAction(fn) {
    if (busy) return;
    busy = true;
    buttons();
    try { await fn(); }
    catch (error) { notice(error.message, true); }
    finally { busy = false; render(); }
  }

  $('scan-folder').onclick = () => protectedAction(async () => {
    const folder = $('folder-path').value.trim();
    if (!folder) throw new Error('请输入商品父目录的完整路径');
    batch = await api('scan', { folder });
    products = batch.products.map(product => ({ ...product, skc: '' }));
  });
  $('listing-table').oninput = ({ target }) => {
    if (!Object.hasOwn(target.dataset, 'index')) return;
    products[Number(target.dataset.index)].skc = target.value;
    buttons();
  };
  $('download-manifest').onclick = () => {
    const rows = [['原文件夹', 'SKC', '素材文件'], ...products.map(({ name, skc, files }) => [name, skc.trim(), files.join(' | ')])];
    download(new Blob(['\uFEFF' + rows.map(csvRow).join('\r\n')], { type: 'text/csv;charset=utf-8' }), '商品清单.csv');
  };
  $('rename-folders').onclick = () => protectedAction(async () => {
    const mappings = products.filter(({ name, skc }) => skc.trim() && skc.trim() !== name).map(({ name, skc }) => ({ name, skc: skc.trim() }));
    if (!mappings.length) return;
    const old = new Map(products.map(item => [item.name, item.skc]));
    const finished = await api('rename', { token: batch.token, mappings });
    const newNames = new Set(mappings.map(row => row.skc));
    batch = finished;
    products = batch.products.map(product => ({ ...product, skc: newNames.has(product.name) ? product.name : old.get(product.name) || '' }));
    notice('已重命名 ' + mappings.length + ' 个商品文件夹');
  });
  $('import-skc').onclick = () => $('skc-input').click();
  $('skc-input').onchange = async ({ target }) => {
    const file = target.files[0];
    target.value = '';
    if (!file) return;
    try {
      if (!batch) throw new Error('先读取商品目录，再导入 SKC 表');
      const [header, ...lines] = parseCsv(await file.text());
      const fields = header?.map(h => h.trim().toLowerCase()) ?? [];
      const folder = fields.findIndex(h => ['原文件夹', 'folder', '文件夹'].includes(h));
      const skc = fields.indexOf('skc');
      if (folder < 0 || skc < 0) throw new Error('CSV 需要含有「原文件夹」和「SKC」列');
      const pairs = new Map();
      for (const line of lines) {
        const name = line[folder]?.trim(), value = line[skc]?.trim();
        if (!name || !value) continue;
        if (pairs.has(name) && pairs.get(name) !== value) throw new Error('文件夹「' + name + '」对应多个 SKC');
        pairs.set(name, value);
      }
      let count = 0;
      for (const product of products) {
        if (!pairs.has(product.name)) continue;
        product.skc = pairs.get(product.name);
        count++;
      }
      render();
      notice('已匹配 ' + count + ' 件商品');
    } catch (error) { notice(error.message, true); }
  };
  $('generate-copy').onclick = () => {
    const name = $('product-name').value.trim(), pattern = $('product-pattern').value.trim();
    if (!name) return notice('请填写商品名称', true);
    const detail = pattern ? '特色为' + pattern + '。' : '';
    $('product-copy').value = '标题\n' + name + (pattern ? '｜' + pattern : '') + '\n\n商品介绍\n这款' + name + '，' +
      (detail || '可查看商品图了解款式细节。') + '\n\n制图提示词\n电商商品摄影，' + name + (pattern ? '，' + pattern : '') +
      '，中性背景，柔和自然光，清晰展示版型、材质和细节，正面全景及局部特写。';
  };
  $('copy-copy').onclick = async () => {
    const copy = $('product-copy').value;
    if (!copy) return;
    try { await navigator.clipboard.writeText(copy); notice('已复制商品文案'); }
    catch { $('product-copy').select(); notice('文案已选中，可手动复制'); }
  };
}
