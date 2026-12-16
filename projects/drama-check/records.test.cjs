const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { normalize, parse, merge, template, toCSV } = require('./records.js');

const verified = {
  title: '落日来信', status: 'protected', checkedAt: '2024-02-29', source: '测试提审记录'
};

test('公开普通脚本全局接口，不依赖 CommonJS', () => {
  const browser = {};
  vm.runInNewContext(readFileSync(require.resolve('./records.js'), 'utf8'), browser);
  assert.equal(browser.DramaRecords.normalize({ title: '剧目' }).status, 'unknown');
});

test('无状态默认为待核实，别名统一整理，缺失编号自动生成', () => {
  const result = normalize({ title: ' 落日来信 ', aliases: '暮色；余晖、暮色, 天光|黄昏' });
  assert.ok(result.id);
  assert.notEqual(result.id, normalize(resultWithoutId(result)).id);
  assert.deepEqual(resultWithoutId(result), {
    title: '落日来信', aliases: ['暮色', '余晖', '天光', '黄昏'],
    synopsis: '', status: 'unknown', source: '', checkedAt: '', owner: '', note: ''
  });
  assert.equal(normalize({ ...verified, status: '未查到' }).status, 'unknown');
});

function resultWithoutId({ id, ...fields }) { return fields; }

test('已开启与未开启都必须有依据及日期，未知状态不可猜测', () => {
  for (const status of ['protected', 'unprotected', '已开启', '未开启']) {
    assert.throws(() => normalize({ ...verified, status, source: ' ' }), /依据/);
    assert.throws(() => normalize({ ...verified, status, checkedAt: '' }), /日期/);
  }
  assert.throws(() => normalize({ ...verified, status: '审核通过' }), /状态/);
  assert.throws(() => normalize({ title: ' ' }), /剧名/);
  assert.throws(() => normalize({ ...verified, id: '"><script>' }), /编号/);
  assert.throws(() => normalize({ ...verified, aliases: [{}] }), /别名/);
});

test('校验闰日、格式、未来日期，兼容表格常用日期', () => {
  assert.equal(normalize({ ...verified, checkedAt: '2024/2/9' }).checkedAt, '2024-02-09');
  for (const checkedAt of ['2023-02-29', '2024-04-31', '0000-01-01', '2024/06-12', '9999-01-01']) {
    assert.throws(() => normalize({ ...verified, checkedAt }), /日期/);
  }
  assert.throws(() => normalize({ title: '测试剧', checkedAt: '9999-01-01' }), /晚于今天/);
});

test('中文 CSV 表头、首字节 BOM、嵌套引号、换行和带分隔符的别名可往返', () => {
  const original = normalize({
    ...verified, title: '来信,你好', aliases: ['余光,此刻', '她“说”', '天,刚亮'],
    synopsis: '第一行\r\n第二行\t"引号"。', owner: '出品方 A', note: '备注\n,第二段'
  });
  const text = toCSV([original]);
  assert.ok(text.startsWith(template()));
  assert.match(template(), /^\ufeff剧名,别名,简介,版权保护状态,核验依据,核验日期,权利方,备注\r\n$/);
  const result = parse(text);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.records.map(resultWithoutId), [resultWithoutId(original)]);
  assert.deepEqual(parse(template()).records, []);
});

test('导出保护公式字符，合法的前置单引号和特殊内容可往返', () => {
  for (const title of ['=1+1', '+SUM(1,2)', '-5', '@test', '＝测试', '\u200b=1', "'=1", "'别名"]) {
    const text = toCSV([{ title }]);
    assert.match(text.slice(template().length), /^"?'[^\r\n]+/);
    assert.equal(parse(text).records[0].title, title);
  }
});

test('表格粘贴支持自选列顺序、英文字段、引号包围的制表符和换行', () => {
  const pasted = '核验日期\t片名\t状态\t依据\tsynopsis\n2024/1/2\t甲\t未开启\t复核\t"段落\tA\n第二行"\n';
  const result = parse(pasted);
  assert.deepEqual(result.errors, []);
  assert.equal(result.records[0].status, 'unprotected');
  assert.equal(result.records[0].synopsis, '段落\tA\n第二行');
  assert.equal(result.records[0].checkedAt, '2024-01-02');
});

test('无表头可粘贴单列剧名和模板八列，避免错误猜测列序', () => {
  const titles = parse('第一部\r\n第二部\n\n第三部').records;
  assert.deepEqual(titles.map(item => item.title), ['第一部', '第二部', '第三部']);
  assert.ok(titles.every(item => item.status === 'unknown'));
  const text = '新剧\t别称\t聚散离合\t已开启\t提审提示\t2024-03-19\t甲公司\t已复核';
  assert.equal(parse(text).records[0].source, '提审提示');
  assert.match(parse('甲剧,已开启').errors[0], /表头/);
});

test('逐行校验报告原始行号，跨行单元格不干扰后续定位', () => {
  const text = '剧名,简介,状态\n甲,"第一行\n第二行",待核实\n乙,,已开启\n丙,缺列\n丁,"没写完,未知';
  const result = parse(text);
  assert.deepEqual(result.records.map(item => item.title), ['甲']);
  assert.match(result.errors[0], /第 4 行.*依据/);
  assert.match(result.errors[1], /第 5 行.*列/);
  assert.match(result.errors[2], /第 6 行.*双引号/);
  assert.match(parse('剧名,剧目\n甲,乙').errors[0], /重复/);
  assert.match(parse('状态,日期\n未开启,2024-09-09').errors[0], /剧名/);
  assert.match(parse('剧名,无法识别\n甲,乙').errors[0], /无法识别/);
  assert.match(parse('剧名\n"甲"余').errors[0], /第 2 行/);
});

test('JSON 数组与包裹的备份保留编号，坏记录单独报错', () => {
  const a = normalize(verified);
  for (const payload of [[a], { version: 1, records: [a] }]) {
    assert.deepEqual(parse(JSON.stringify(payload)), { records: [a], errors: [] });
  }
  assert.match(parse(JSON.stringify([a, { title: '' }])).errors[0], /第 2 条.*剧名/);
  assert.match(parse('[1,2]').errors[0], /第 1 条.*对象/);
  assert.match(parse('{bad}').errors[0], /JSON/);
  assert.match(parse('{"data": []}').errors[0], /records/);
});

test('合并以业务内容去重，同名异版和冲突证据保留，ID 碰撞重新分配', () => {
  const a = normalize({ ...verified, aliases: ['A', 'B'] });
  const b = { ...a, owner: '另一发行方' };
  const c = { ...a, status: 'unprotected', source: '另一次核验' };
  const result = merge([a], [{ ...a, aliases: ['B', 'A'], id: 'new' }, b, b, c, { ...a, note: '复审' }]);
  assert.equal(result.added, 3);
  assert.equal(result.skipped, 2);
  assert.equal(new Set(result.records.map(item => item.id)).size, 4);
  assert.equal(result.records[0].id, a.id);
  assert.equal(result.records.filter(item => item.status === 'unprotected').length, 1);
  assert.equal(b.id, a.id);
  assert.equal(merge(result.records, parse(toCSV(result.records)).records).added, 0);
});
