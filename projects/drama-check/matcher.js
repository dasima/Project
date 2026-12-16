(function (root) {
  'use strict';

  const compact = value => String(value ?? '').normalize('NFKC')
    .toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

  // Optimal string alignment counts an adjacent swap as one typo.
  function typoDistance(a, b) {
    let prev2;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const row = [i];
      for (let j = 1; j <= b.length; j++) {
        row[j] = Math.min(row[j - 1] + 1, prev[j] + 1,
          prev[j - 1] + Number(a[i - 1] !== b[j - 1]));
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
          row[j] = Math.min(row[j], prev2[j - 2] + 1);
        }
      }
      prev2 = prev;
      prev = row;
    }
    return prev[b.length];
  }

  function titleMatch(query, record) {
    const names = [record.title, ...(Array.isArray(record.aliases) ? record.aliases : [])];
    let best;
    for (const [index, original] of names.entries()) {
      const name = compact(original);
      if (!name) continue;
      const highlights = [String(original)];
      if (name === query) return { score: index ? 99 : 100, kind: index ? 'alias' : 'exact', highlights };
      const a = Array.from(query);
      const b = Array.from(name);
      const min = Math.min(a.length, b.length);
      const max = Math.max(a.length, b.length);
      if (min < 2) continue;
      let score, kind;
      if (name.includes(query) || query.includes(name)) {
        score = Math.round(60 + 36 * min / max);
        kind = 'partial';
      } else {
        // A single different character in very short titles is weak evidence.
        const allowed = Math.min(3, Math.max(1, Math.floor(max * 0.28)));
        if (min < 3 || max > 128 || max - min > allowed) continue;
        const distance = typoDistance(a, b);
        if (distance > allowed) continue;
        score = Math.round(91 * (1 - distance / max));
        kind = 'similar';
      }
      if (!best || score > best.score) best = { score, kind, highlights };
    }
    return best;
  }

  // Only synopsis matching uses these related expressions. The returned evidence
  // always quotes words in the record, including for an alternative expression.
  const themes = [
    /重生|重活一世|重来一世|重活一次|再活一世|重回前世/,
    /复仇|报仇|雪恨|报复仇人|讨回公道/,
    /重逢|再次相遇|再度相遇|久别重遇|再相逢|再次邂逅/,
    /复合|重归于好|破镜重圆|重修旧好/,
    /闪婚|闪电结婚|闪电领证|火速结婚/,
    /协议结婚|契约婚姻|合约婚姻|协议婚姻|契约结婚|合约结婚|假结婚|假扮夫妻/,
    /替嫁|代嫁|替姐出嫁|代姐出嫁|替妹妹出嫁/,
    /豪门|豪族|富豪之家|豪门世家|名门望族/,
    /总裁|霸总|集团总裁|集团掌门人|集团掌舵人/,
    /千金|富家小姐|豪门小姐|富家女/,
    /抱错|被调包|被掉包|错换人生|互换身份/,
    /隐瞒身份|隐藏身份|隐姓埋名|隐瞒了身份|隐瞒真实身份/,
    /失忆|失去记忆|丧失记忆|失去了记忆|记忆丧失/,
    /穿越|穿书|穿进书中|穿进小说|穿到古代|穿回古代/,
    /青梅竹马|两小无猜|儿时玩伴|童年玩伴/,
    /背叛|出卖|背弃/, /陷害|诬陷|栽赃|蒙冤/, /查明真相|查出真相|揭开真相|调查真相|追查真相/,
    /车祸|交通事故|车祸事故/, /双胞胎|双生子|双生姐妹|孪生/,
    /回乡|返乡|回到家乡|回到故乡|回到老家|重返故乡|回到山村|回村|返村|归乡/,
    /创业|创办公司|开办公司|自主创业|白手起家/, /继承|接手|接管/,
    /老店|祖传店铺|百年老铺|祖传老铺|老字号/, /破产|家道中落|倾家荡产/,
    /逆袭|翻身|逆风翻盘|逆转人生/, /辞职|离职|辞去工作|辞掉工作/,
    /寻亲|寻找亲人|寻找生父|寻找生母|找寻亲人|寻找亲生父母/,
    /带娃|带着孩子|独自抚养|独自养育|独自带大|独自拉扯/,
    /离婚|解除婚姻|结束婚姻|离异/, /身世之谜|身世秘密|身世真相|真实身世/
  ];
  const filler = /(?:这部短剧|本剧|故事讲述|讲述了|男女主角|男主角|女主角|男主人公|女主人公|主人公|女主|男主|一个|一位|一名|一场|因为|为了|最终|后来|于是|开始|自己|他们|她们|两人|二人|故事|意外地|没想到|过程中|之后|之中|的|了|与|和|在|而|又|并|却|被|他|她|是|从|将|把|后|着|也|到|为|让|都|就|才)|[^\p{L}\p{N}]+/gu;

  function describe(text) {
    const raw = String(text ?? '').normalize('NFKC').toLowerCase();
    const parts = raw.split(filler).map(s => Array.from(s)).filter(s => s.length > 1);
    const pairs = new Set();
    for (const part of parts) {
      for (let i = 1; i < part.length; i++) pairs.add(part[i - 1] + part[i]);
    }
    const terms = new Map();
    themes.forEach((pattern, i) => {
      const found = pattern.exec(raw);
      if (found) terms.set(i, found[0]);
    });
    return { plain: compact(raw), pairs, terms, parts };
  }

  function synopsisMatch(query, record) {
    if (!record.synopsis) return;
    const doc = describe(record.synopsis);
    if (doc.plain === query.plain) {
      return { score: 100, kind: 'synopsis', highlights: [Array.from(String(record.synopsis).trim()).slice(0, 18).join('')] };
    }
    const common = [...doc.terms].filter(([key]) => query.terms.has(key)).map(([, word]) => word);
    const pairs = [...doc.pairs].filter(pair => query.pairs.has(pair));
    const fragments = [];
    for (const part of doc.parts) {
      let start = 0;
      for (let end = 1; end <= part.length; end++) {
        if (end < part.length && query.pairs.has(part[end - 1] + part[end])) continue;
        if (end - start > 1) fragments.push(part.slice(start, end).join(''));
        start = end;
      }
    }
    fragments.sort((a, b) => b.length - a.length);
    const longest = fragments[0]?.length ?? 0;
    if (common.length < 2 && pairs.length < 3 && !(common.length && pairs.length >= 2)) return;
    // Reward overlapping phrases and motifs, while allowing an excerpt of a longer plot.
    const weight = item => item.pairs.size + 4 * item.terms.size;
    const overlap = pairs.length + 4 * common.length;
    const left = weight(query), right = weight(doc);
    const coverage = overlap / Math.min(left, right);
    const dice = 2 * overlap / (left + right);
    if (dice < 0.12 && coverage < 0.35 && longest < 6 && common.length < 2) return;
    const score = Math.min(98, Math.round(100 * (0.65 * dice + 0.35 * coverage)));
    if (score < 12) return;
    const highlights = [];
    for (const word of [...common, ...fragments]) {
      if (!highlights.some(old => old.includes(word))) highlights.push(Array.from(word).slice(0, 18).join(''));
      if (highlights.length === 5) break;
    }
    return { score, kind: 'synopsis', highlights };
  }

  function search(records, query, mode = 'title') {
    if (!Array.isArray(records) || !['title', 'synopsis'].includes(mode)) return [];
    const byTitle = mode === 'title';
    const input = byTitle ? compact(query) : describe(query);
    if (byTitle ? !input : Array.from(input.plain).length < 4) return [];
    const match = byTitle ? titleMatch : synopsisMatch;
    const results = [];
    for (const record of records) {
      if (!record || typeof record !== 'object') continue;
      const hit = match(input, record);
      if (hit) results.push({ record, ...hit });
    }
    return results.sort((a, b) => b.score - a.score);
  }

  const api = { search };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.DramaMatch = api;
})(typeof window === 'undefined' ? null : window);
