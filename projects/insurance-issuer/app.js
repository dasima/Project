const $ = (selector) => document.querySelector(selector);
const defaultRegion = '中华人民共和国境内（不含港澳台）';
const services = [
  ['damage', '机动车损失服务'], ['thirdParty', '机动车第三者责任服务'],
  ['driver', '机动车车上人员责任服务—司机'], ['passenger', '机动车车上人员责任服务—乘客'],
];
const tabs = ['基本信息', '车辆信息', '服务方案', '约定与签章'];
const groups = [
  [
    { title: '服务方信息', icon: 'shield', fields: [
      ['company', '服务方（公司名称）', '请输入公司全称', 90, 'text', true, true],
      ['phone', '客服电话', '请输入客服电话', 36, 'tel'],
      ['number', '服务单号', '按公司编号规则填写', 48, 'text', true],
      ['paymentTime', '收费确认时间', '', 16, 'datetime-local'],
      ['confirmationTime', '投保确认时间', '', 16, 'datetime-local'],
    ] },
    { title: '客户信息', icon: 'person', fields: [
      ['owner', '车辆所有人', '请输入个人姓名或单位名称', 100, 'text', true],
      ['holder', '被服务人', '请输入个人姓名或单位名称', 100, 'text', true],
      ['identity', '身份证号 / 组织机构代码', '请输入证件号码', 36, 'text', false, true],
      ['address', '地址', '请输入联系地址', 180, 'text', false, true],
    ] },
  ],
  [
    { title: '车辆信息', icon: 'car', hint: '车牌号码和 VIN 码至少填写一项。', fields: [
      ['plate', '车牌号码', '请输入车牌号码', 16], ['vin', 'VIN 码', '17 位车辆识别代号', 17],
      ['model', '厂牌型号', '请输入厂牌型号', 80], ['engine', '发动机号', '请输入发动机号', 36],
      ['vehicleType', '车辆种类', '请输入车辆种类', 32], ['usage', '使用性质', '请输入使用性质', 24],
      ['seats', '核定人数', '人数', 3], ['load', '核定载质量', '请输入数值及单位', 24],
      ['registered', '初次登记日期', '', 10, 'date'], ['vehicleAge', '已使用年限', '请输入使用年限', 16],
      ['region', '行驶区域', '', 120, 'text', false, true],
    ] },
  ],
  [
    { title: '服务期限', icon: 'file', fields: [
      ['startsAt', '服务开始时间', '', 16, 'datetime-local', true],
      ['endsAt', '服务结束时间', '', 16, 'datetime-local', true],
    ] },
  ],
  [
    { title: '约定与提示', icon: 'file', fields: [
      ['agreements', '特别约定', '填写双方约定，可按条目分行。', 700, 'textarea', false, true],
      ['notice', '重要提示', '填写服务条款、免责事项、出险报案要求或争议解决方式等适用内容。', 1000, 'textarea', false, true],
    ] },
  ],
];

const form = $('#policy-form');
const inputs = new Map();
let currentTab = 0;
let record;
let busy = false;
let dirty = false;
let listSequence = 0;
let listPage = 1;
let toastTimer;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function field(info, section) {
  const [name, label, placeholder, max, type = 'text', required = false, wide = false] = info;
  const wrap = el('div', '', wide ? 'field wide' : 'field');
  const title = el('label', label, label ? '' : 'sr-only');
  title.htmlFor = `field-${name}`;
  if (required) title.append(el('span', ' *', 'required'));
  const input = el(type === 'textarea' ? 'textarea' : 'input');
  input.id = title.htmlFor;
  input.name = name;
  input.maxLength = max;
  if (type === 'textarea') input.rows = name === 'notice' ? 5 : 4;
  else input.type = type;
  input.placeholder = placeholder;
  input.required = required;
  input.autocomplete = 'off';
  if (name.endsWith('Limit') || name.endsWith('Fee')) input.inputMode = 'decimal';
  if (name === 'seats') input.inputMode = 'numeric';
  if (name === 'plate' || name === 'vin') input.autocapitalize = 'characters';
  if (type === 'date' || type === 'datetime-local') {
    input.min = type === 'date' ? '0001-01-01' : '0001-01-01T00:00';
    input.max = type === 'date' ? '9999-12-31' : '9999-12-31T23:59';
  }
  const error = el('small', '', 'field-error');
  error.id = `error-${name}`;
  error.hidden = true;
  input.setAttribute('aria-describedby', error.id);
  wrap.append(title, input, error);
  inputs.set(name, { input, error, section });
  return wrap;
}

function heading(title, glyph) {
  const h = el('h2', '', 'section-heading');
  const badge = el('span', '', 'section-icon');
  badge.append(icon(glyph));
  h.append(badge, el('span', title));
  return h;
}

function buildServices(section) {
  const block = el('div', '', 'form-section');
  block.append(heading('服务项目', 'shield'), el('p', '填写选用项目的责任限额与服务费，至少填一项。', 'section-hint'));
  const grid = el('div', '', 'service-grid');
  for (const title of ['服务种类', '责任限额（元）', '服务费（元）']) grid.append(el('span', title, 'service-grid-label'));
  for (const [key, label] of services) {
    grid.append(el('span', label, 'service-label'));
    for (const [suffix, caption] of [['Limit', '责任限额'], ['Fee', '服务费']]) {
      const wrap = field([`${key}${suffix}`, `${label}${caption}`, '0.00', 13], section);
      wrap.firstElementChild.classList.add('sr-only');
      grid.append(wrap);
    }
    const row = el('tr');
    const labelCell = el('th', label);
    labelCell.scope = 'row';
    row.append(labelCell);
    for (const suffix of ['Limit', 'Fee']) {
      const value = el('td');
      value.dataset.sheet = `${key}${suffix}`;
      row.append(value);
    }
    $('#preview-services').append(row);
  }
  const total = el('div', '', 'fee-total');
  const amount = el('strong');
  amount.id = 'total-display';
  total.append(el('span', '服务费合计'), amount);
  block.append(grid, total);
  return block;
}

for (const [index, title] of tabs.entries()) {
  const tab = el('button', title, 'tab');
  tab.id = `tab-${index}`;
  tab.type = 'button';
  tab.setAttribute('role', 'tab');
  tab.setAttribute('aria-controls', `panel-${index}`);
  tab.addEventListener('click', () => selectTab(index));
  tab.addEventListener('keydown', (event) => {
    const destination = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (destination === undefined) return;
    event.preventDefault();
    selectTab(destination);
    $(`#tab-${destination}`).focus();
  });
  $('#tabs').append(tab);

  const panel = el('div', '', 'form-panel');
  panel.id = `panel-${index}`;
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', tab.id);
  for (const group of groups[index]) {
    const block = el('div', '', 'form-section');
    block.append(heading(group.title, group.icon));
    if (group.hint) block.append(el('p', group.hint, 'section-hint'));
    const grid = el('div', '', 'field-grid');
    for (const item of group.fields) grid.append(field(item, index));
    block.append(grid);
    panel.append(block);
  }
  if (index === 2) panel.append(buildServices(index));
  if (index === 3) {
    const note = el('div', '', 'sign-note');
    note.append(icon('info'), el('span', '签章与签字栏留空，可打印后签章及签字。'));
    panel.append(note);
  }
  form.append(panel);
}

function selectTab(index) {
  currentTab = index;
  for (const [position] of tabs.entries()) {
    const tab = $(`#tab-${position}`);
    tab.setAttribute('aria-selected', position === index);
    tab.tabIndex = position === index ? 0 : -1;
    $(`#panel-${position}`).hidden = position !== index;
  }
  $('#previous-tab').hidden = index === 0;
  $('#next-tab').hidden = index === tabs.length - 1;
}

function readForm() {
  const data = Object.fromEntries([...inputs].map(([key, { input }]) => [key, input.value.trim()]));
  data.region ||= defaultRegion;
  data.plate = data.plate.toUpperCase();
  data.vin = data.vin.toUpperCase();
  return data;
}

function toCents(value) {
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(value)) return null;
  const [yuan, fraction = ''] = value.split('.');
  return Number(yuan) * 100 + Number(fraction.padEnd(2, '0'));
}

const currency = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatMoney = (cents) => currency.format(cents / 100);

function uppercaseFee(cents) {
  const digits = '零壹贰叁肆伍陆柒捌玖';
  const yuan = Math.floor(cents / 100);
  const groups = [Math.floor(yuan / 1e8), Math.floor(yuan / 1e4) % 1e4, yuan % 1e4];
  let result = '';
  for (const [index, group] of groups.entries()) {
    if (!group) continue;
    if (result && (group < 1000 || (index === 2 && !groups[1]))) result += '零';
    let section = '';
    let zero = false;
    for (const [position, char] of String(group).padStart(4, '0').split('').entries()) {
      if (char !== '0') {
        section += (zero ? '零' : '') + digits[Number(char)] + ['仟', '佰', '拾', ''][position];
        zero = false;
      } else if (section) zero = true;
    }
    result += section + ['亿', '万', ''][index];
  }
  const jiao = Math.floor(cents / 10) % 10;
  const fen = cents % 10;
  result = (result || '零') + '元';
  if (jiao) result += digits[jiao] + '角';
  if (fen) result += (!jiao && yuan ? '零' : '') + digits[fen] + '分';
  return result + (!jiao && !fen ? '整' : '');
}

function periodPart(value) {
  if (!value) return '____年__月__日 __时__分';
  const [date, time] = value.split('T');
  const [year, month, day] = date.split('-');
  const [hour, minute] = time.split(':');
  return `${year}年${month}月${day}日 ${hour}时${minute}分`;
}

function syncPreview() {
  const data = readForm();
  let cents = 0;
  let feesEntered = false;
  for (const [key] of services) {
    const fee = toCents(data[`${key}Fee`]);
    if (fee !== null) {
      cents += fee;
      feesEntered = true;
    }
    for (const suffix of ['Limit', 'Fee']) {
      const name = `${key}${suffix}`;
      const value = toCents(data[name]);
      data[name] = value === null ? '' : formatMoney(value);
    }
  }
  data.total = feesEntered ? formatMoney(cents) : '';
  data.uppercaseFee = `大写${feesEntered ? `：${record.uppercaseFee || uppercaseFee(cents)}` : ''}`;
  data.period = `${periodPart(data.startsAt)} 至 ${periodPart(data.endsAt)}`;
  for (const key of ['paymentTime', 'confirmationTime']) data[key] = data[key].replace('T', ' ');
  for (const target of $('#paper').querySelectorAll('[data-sheet]')) target.textContent = data[target.dataset.sheet] || '';
  $('#total-display').textContent = `¥ ${formatMoney(cents)}`;
}

function showState() {
  const issued = record.status === 'issued';
  const title = issued ? '查看服务单' : record.version ? '编辑草稿' : '新建服务单';
  $('#editor-title').textContent = title;
  $('#breadcrumb-current').textContent = title;
  $('#editor-description').textContent = issued ? `服务单号 ${record.data.number}` : '录入服务方、客户和车辆资料，核对预览后生成单据。';
  $('#issue span').textContent = issued ? '下载 Excel' : '生成并下载';
  $('#save-draft').hidden = issued;
  $('#print').hidden = !issued;
  $('#dialog-print').hidden = !issued;
  $('#preview-status').textContent = issued ? '已生成 · 可打印' : '随录入实时更新';
  const status = $('#form-state');
  status.classList.toggle('saved', !dirty && Boolean(record.version));
  if (issued) status.replaceChildren(icon('check'), '已生成');
  else if (dirty) status.textContent = '有未保存的更改';
  else if (record.version) status.replaceChildren(icon('check'), '草稿已保存');
  else status.replaceChildren('带 ', el('span', '*', 'required'), ' 为必填项');
}

function setFieldError(name, message = '') {
  const entry = inputs.get(name);
  if (!entry) return;
  entry.error.textContent = message;
  entry.error.hidden = !message;
  if (message) entry.input.setAttribute('aria-invalid', 'true');
  else entry.input.removeAttribute('aria-invalid');
}

function clearErrors() {
  for (const name of inputs.keys()) setFieldError(name);
}

function setRecord(next) {
  record = next || { id: crypto.randomUUID(), version: 0, status: 'draft', data: { region: defaultRegion } };
  dirty = false;
  clearErrors();
  for (const [key, { input }] of inputs) {
    input.value = record.data[key] || '';
    input.readOnly = record.status === 'issued';
  }
  selectTab(0);
  syncPreview();
  showState();
}

function toast(message, error = false) {
  clearTimeout(toastTimer);
  const notice = el('div', '', `toast${error ? ' toast-error' : ''}`);
  notice.append(icon(error ? 'info' : 'check'), el('span', message));
  $('#notifications').replaceChildren(notice);
  toastTimer = setTimeout(() => $('#notifications').replaceChildren(), error ? 8500 : 4500);
}

async function fetchAPI(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'X-Issuer-Request': '1', ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (!response.ok) {
    const error = await response.json();
    throw Object.assign(new Error(error.message), { fields: error.fields });
  }
  return response;
}

async function download(id) {
  const response = await fetchAPI(`/api/records/${id}/xlsx`);
  const filename = response.headers.get('content-disposition')?.split("UTF-8''")[1];
  const url = URL.createObjectURL(await response.blob());
  const link = el('a');
  link.href = url;
  link.download = filename ? decodeURIComponent(filename) : '机动车安全服务单.xlsx';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

async function save(action) {
  if (busy) return;
  busy = true;
  $('#save-draft').disabled = true;
  $('#issue').disabled = true;
  for (const { input } of inputs.values()) input.readOnly = true;
  clearErrors();
  let saved = false;
  try {
    if (record.status !== 'issued') {
      const tab = currentTab;
      const result = await fetchAPI(`/api/records/${record.id}`, {
        method: 'PUT', body: JSON.stringify({ action, version: record.version, data: readForm() }),
      });
      setRecord(await result.json());
      selectTab(tab);
      saved = true;
    }
    if (action === 'issue') await download(record.id);
    toast(action === 'draft' ? '草稿已保存' : saved ? '服务单已生成，Excel 下载已开始' : 'Excel 下载已开始');
  } catch (error) {
    if (error.fields) {
      const invalid = [...inputs.keys()].filter((key) => error.fields[key]);
      for (const key of invalid) setFieldError(key, error.fields[key]);
      if (invalid.length) {
        const entry = inputs.get(invalid[0]);
        selectTab(entry.section);
        requestAnimationFrame(() => entry.input.focus());
      }
    }
    toast(saved ? '服务单已生成，下载失败。请使用“下载 Excel”重试。' : error.message, true);
  } finally {
    busy = false;
    $('#save-draft').disabled = false;
    $('#issue').disabled = false;
    for (const { input } of inputs.values()) input.readOnly = record.status === 'issued';
  }
}

function view(name) {
  const showingRecords = name === 'records';
  $('#editor').hidden = showingRecords;
  $('#records').hidden = !showingRecords;
  $('#nav-new').toggleAttribute('aria-current', !showingRecords);
  $('#nav-records').toggleAttribute('aria-current', showingRecords);
  (showingRecords ? $('#nav-records') : $('#nav-new')).setAttribute('aria-current', 'page');
  if (showingRecords) $('#breadcrumb-current').textContent = '出单记录';
  else showState();
  window.scrollTo(0, 0);
}

function canReplace() {
  return !busy && (!dirty || window.confirm('当前单据有未保存的更改。放弃这些更改？'));
}

function newRecord() {
  if (!canReplace()) return;
  setRecord();
  view('editor');
}

function renderRecords(result) {
  const body = $('#records-body');
  body.replaceChildren();
  for (const item of result.items) {
    const row = el('tr');
    const issued = item.status === 'issued';
    const data = item.data;
    const updated = item.updatedAt.slice(0, 16).replace('T', ' ');
    row.append(el('td', data.number || '未编号', 'record-number'), el('td', data.holder || '—'), el('td', data.plate || data.vin || '—'), el('td', issued ? `¥ ${formatMoney(item.totalCents)}` : '—'));
    const status = el('td');
    status.append(el('span', issued ? '已生成' : '草稿', `status-pill ${item.status}`));
    row.append(status, el('td', updated, 'record-time'));
    const buttons = el('td');
    const open = el('button', issued ? '查看' : '继续编辑', 'text-button');
    open.type = 'button';
    open.addEventListener('click', async () => {
      if (!canReplace()) return;
      busy = true;
      try {
        setRecord(await (await fetchAPI(`/api/records/${item.id}`)).json());
        view('editor');
      } catch (error) {
        toast(error.message, true);
      } finally {
        busy = false;
      }
    });
    buttons.append(open);
    if (issued) {
      const exportButton = el('button', '下载', 'text-button');
      exportButton.type = 'button';
      exportButton.addEventListener('click', async () => {
        try { await download(item.id); }
        catch (error) { toast(error.message, true); }
      });
      buttons.append(exportButton);
    }
    row.append(buttons);
    body.append(row);
  }
  if (!result.items.length) {
    const empty = el('td', $('#search').value || $('#status-filter').value ? '没有符合条件的服务单。' : '暂无出单记录。', 'empty');
    empty.colSpan = 7;
    const row = el('tr');
    row.append(empty);
    body.append(row);
  }
  listPage = result.page;
  $('#record-count').textContent = `共 ${result.total} 条记录`;
  $('#record-pages').hidden = result.pages <= 1;
  $('#page-count').textContent = `${result.page} / ${result.pages}`;
  $('#records-prev').disabled = result.page <= 1;
  $('#records-next').disabled = result.page >= result.pages;
}

async function reloadRecords(page = 1) {
  const request = ++listSequence;
  const params = new URLSearchParams({ q: $('#search').value, status: $('#status-filter').value, page });
  try {
    const result = await (await fetchAPI(`/api/records?${params}`)).json();
    if (request === listSequence) renderRecords(result);
  } catch (error) {
    if (request === listSequence) toast(error.message, true);
  }
}

form.addEventListener('submit', (event) => event.preventDefault());
form.addEventListener('input', (event) => {
  dirty = true;
  setFieldError(event.target.name);
  syncPreview();
  showState();
});
window.addEventListener('beforeunload', (event) => {
  if (dirty) event.preventDefault();
});

$('#nav-new').addEventListener('click', newRecord);
$('#records-new').addEventListener('click', newRecord);
$('#nav-records').addEventListener('click', () => {
  if (!canReplace()) return;
  if (dirty) setRecord(record.version ? record : undefined);
  view('records');
  reloadRecords();
});
$('#save-draft').addEventListener('click', () => save('draft'));
$('#issue').addEventListener('click', () => save('issue'));
$('#previous-tab').addEventListener('click', () => selectTab(currentTab - 1));
$('#next-tab').addEventListener('click', () => selectTab(currentTab + 1));
$('#print').addEventListener('click', () => window.print());
$('#dialog-print').addEventListener('click', () => window.print());
$('#expand').addEventListener('click', () => {
  const paper = $('#paper').cloneNode(true);
  paper.removeAttribute('id');
  paper.querySelector('#preview-services').removeAttribute('id');
  $('#dialog-paper').replaceChildren(paper);
  $('#preview-dialog').showModal();
});
$('#record-filters').addEventListener('submit', (event) => {
  event.preventDefault();
  reloadRecords();
});
$('#search').addEventListener('input', () => reloadRecords());
$('#status-filter').addEventListener('change', () => reloadRecords());
$('#records-prev').addEventListener('click', () => reloadRecords(listPage - 1));
$('#records-next').addEventListener('click', () => reloadRecords(listPage + 1));

setRecord();
