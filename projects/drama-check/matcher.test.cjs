const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { search } = require('./matcher.js');

const records = [
  { id: 1, title: '回声里的夏天', aliases: ['风从港口来', '港口来风'], synopsis: '女主遭丈夫背叛，重活一世，决定向仇人报仇。' },
  { id: 2, title: '风从港口来', synopsis: '金牌律师遭人陷害，洗脱罪名后回乡创业。' },
  { id: 3, title: '风从港口来·续篇', synopsis: '医生丧失记忆，多年后和童年玩伴再度相遇。' },
  { id: 4, title: '山海 A1', synopsis: '霸总与富家小姐闪电领证，后来相知相爱。' },
  { id: 5, title: '雾' }
];

test('works as a standalone browser script without require', () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('./matcher.js'), 'utf8'), context);
  assert.equal(context.window.DramaMatch.search(records, '回声里的夏天')[0].record.id, 1);
});

test('normalizes title punctuation, spaces, full-width letters and digits', () => {
  assert.equal(search(records, ' 《山海·ａ１》 ')[0].score, 100);
  assert.deepEqual(search(records, '《风从 港口来》', 'title').map(hit => [hit.record.id, hit.kind]),
    [[2, 'exact'], [1, 'alias'], [3, 'partial']]);
  assert.deepEqual(search(records, '港口来风')[0].highlights, ['港口来风']);
});

test('allows one typo or adjacent transposition, including in an alias', () => {
  for (const query of ['回声里的夏夭', '回里声的夏天', '港口莱风']) {
    const [hit] = search(records, query);
    assert.equal(hit.record.id, 1);
    assert.equal(hit.kind, 'similar');
  }
});

test('does not expand a single character or turn two-character near misses into hits', () => {
  assert.deepEqual(search(records, '港'), []);
  assert.equal(search(records, '雾')[0].kind, 'exact');
  assert.deepEqual(search([{ title: '春风' }], '晚风'), []);
  assert.deepEqual(search(records, '天南地北'), []);
});

test('preserves same-title records, independent of rights metadata, without mutations', () => {
  const sources = Object.freeze([
    Object.freeze({ title: '云朵', status: 'unknown' }), Object.freeze({ title: '云朵', status: 'protected' })
  ]);
  const hits = search(sources, '云朵');
  assert.equal(hits.length, 2);
  hits.forEach((hit, i) => {
    assert.equal(hit.record, sources[i]);
    assert.equal(hit.score, 100);
    assert.deepEqual(Object.keys(hit).sort(), ['highlights', 'kind', 'record', 'score']);
  });
});

test('matches several paraphrased plot clues and cites the record’s own wording', () => {
  for (const [query, id, evidence] of [
    ['女主被丈夫出卖后重生复仇', 1, ['重活一世', '报仇', '背叛']],
    ['返乡女子创办公司', 2, ['回乡', '创业']],
    ['失忆后重逢青梅竹马', 3, ['再度相遇', '丧失记忆', '童年玩伴']],
    ['豪门千金闪婚总裁', 4, ['闪电领证', '霸总', '富家小姐']]
  ]) {
    const hits = search(records, query, 'synopsis');
    assert.deepEqual(hits.map(hit => hit.record.id), [id]);
    const [hit] = hits;
    assert.equal(hit.kind, 'synopsis');
    assert.ok(hit.score > 0 && hit.score < 100 && Number.isInteger(hit.score));
    assert.ok(evidence.every(word => hit.highlights.includes(word)));
    assert.ok(hit.highlights.every(word => hit.record.synopsis.includes(word)));
  }
});

test('ranks a complete synopsis before a similar text and explains uncommon phrases', () => {
  const query = '落魄画师修复古画，破解边城谜案。';
  const hits = search([{ synopsis: '年轻学徒修复古画时发现密信。' }, { synopsis: query }], query, 'synopsis');
  assert.equal(hits[0].score, 100);
  assert.ok(hits[1].score < 100);
  assert.ok(hits[1].highlights.includes('修复古画'));
});

test('rejects sparse, unrelated or missing synopsis data and unsupported input', () => {
  for (const query of ['', '…  ?', '总裁', '这部短剧讲述了一位男主角的故事', '乌鸦飞过海面去寻找食物', '女主的丈夫经营水族馆']) {
    assert.deepEqual(search(records, query, 'synopsis'), []);
  }
  assert.deepEqual(search([{}, null, { title: '甲', aliases: null }], '甲乙丙'), []);
  assert.deepEqual(search(null, '港口'), []);
  assert.deepEqual(search(records, '《》'), []);
  assert.deepEqual(search(records, '港口', 'unknown'), []);
});
