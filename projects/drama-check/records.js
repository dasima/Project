(function (root) {
  'use strict';

  const columns = {
    title: ['剧名', '片名', '剧目', '剧目名称', '短剧名称', '短剧名', '作品名称', '名称'],
    aliases: ['别名', '曾用名', '其他剧名', '又名'],
    synopsis: ['简介', '剧情简介', '剧情梗概', '内容简介', '故事简介', '剧情'],
    status: ['版权保护状态', '保护状态', '状态', '版权状态', '版权保护', '是否开启版权保护', '是否开启'],
    source: ['核验依据', '依据', '来源', '核实依据', '提审提示', '平台提示', '原话', '证据来源'],
    checkedAt: ['核验日期', '核实日期', '核验时间', '日期', '查询日期', '提审日期', '确认日期', '记录日期'],
    owner: ['权利方', '出品方', '版权方', '权利人', '权利方/出品方', '权利方或出品方'],
    note: ['备注', '说明']
  };
  const keys = Object.keys(columns);
  const headers = new Map([['id', 'id'], ['记录编号', 'id']]);
  for (const key of keys) {
    for (const name of [key, ...columns[key]]) headers.set(name.toLowerCase(), key);
  }
  const labels = { protected: '已开启', unprotected: '未开启', unknown: '待核实' };
  const statuses = new Map([
    ['已开启版权保护', 'protected'], ['已保护', 'protected'], ['开启', 'protected'], ['是', 'protected'],
    ['未开启版权保护', 'unprotected'], ['未保护', 'unprotected'], ['否', 'unprotected'],
    ['', 'unknown'], ['未知', 'unknown'], ['未核实', 'unknown'], ['待核验', 'unknown'], ['未查到', 'unknown']
  ]);
  for (const [key, label] of Object.entries(labels)) {
    statuses.set(key, key);
    statuses.set(label, key);
  }

  function field(value, name) {
    if (value == null) return '';
    if (typeof value !== 'string') throw new Error(name + '应填写文本');
    return value.replace(/\r\n?/g, '\n').trim();
  }

  const separator = /[、，,；;|｜\n]/;
  function aliases(value) {
    if (!Array.isArray(value)) {
      const input = field(value, '别名');
      // CSV uses a JSON array only when an alias itself contains separators.
      if (/^\[\s*"/.test(input)) {
        try { value = JSON.parse(input); }
        catch { throw new Error('别名数组格式不正确'); }
      } else value = input.split(separator);
    }
    return [...new Set(value.map(item => field(item, '别名')).filter(Boolean))];
  }

  function dateField(value) {
    const text = field(value, '核验日期');
    if (!text) return '';
    const parts = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})$/.exec(text);
    if (!parts) throw new Error('核验日期请按 YYYY-MM-DD 填写');
    const iso = parts[1] + '-' + parts[3].padStart(2, '0') + '-' + parts[4].padStart(2, '0');
    const date = new Date(iso + 'T00:00:00Z');
    if (parts[1] === '0000' || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso) {
      throw new Error('核验日期无效');
    }
    const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    if (iso > today) throw new Error('核验日期不能晚于今天（北京时间）');
    return iso;
  }

  function newId() {
    if (root.crypto?.randomUUID) return root.crypto.randomUUID();
    return 'drama-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  function normalize(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('每条记录应为一个对象');
    const title = field(raw.title, '剧名');
    if (!title) throw new Error('请填写剧名');
    const status = statuses.get(field(raw.status, '版权保护状态').toLowerCase());
    if (!status) throw new Error('版权保护状态请填写已开启、未开启或待核实');
    const source = field(raw.source, '核验依据');
    const checkedAt = dateField(raw.checkedAt);
    if (status !== 'unknown' && (!source || !checkedAt)) {
      throw new Error('标记已开启或未开启时，请同时填写核验依据和核验日期');
    }
    const id = field(raw.id, '记录编号') || newId();
    if (!/^[a-zA-Z0-9_.:-]+$/.test(id)) throw new Error('记录编号包含无效字符');
    return {
      id, title, aliases: aliases(raw.aliases), synopsis: field(raw.synopsis, '简介'),
      status, source, checkedAt, owner: field(raw.owner, '权利方'), note: field(raw.note, '备注')
    };
  }

  // A leading apostrophe prevents spreadsheet programs from evaluating imported text.
  // Double any real leading apostrophe so a round trip preserves it.
  const formula = /^[\s\u0000-\u001f\u200b]*[=+@\-＝＋＠－]/;
  function encodeCell(value) {
    if (value.startsWith("'") || formula.test(value)) value = "'" + value;
    if (/["\t,\r\n]/.test(value)) return '"' + value.replace(/"/g, '""') + '"';
    return value;
  }
  function decodeCell(value) {
    return value.startsWith("'") && (value[1] === "'" || formula.test(value.slice(1))) ? value.slice(1) : value;
  }

  function template() {
    return '\ufeff' + keys.map(key => columns[key][0]).join(',') + '\r\n';
  }

  function toCSV(records) {
    return template() + records.map(raw => {
      const entry = normalize(raw);
      entry.status = labels[entry.status];
      entry.aliases = entry.aliases.some(name => separator.test(name) || /^\[\s*"/.test(name))
        ? JSON.stringify(entry.aliases) : entry.aliases.join('、');
      return keys.map(key => encodeCell(entry[key])).join(',') + '\r\n';
    }).join('');
  }

  function detectDelimiter(text) {
    let quoted = false;
    for (const c of text.trimStart()) {
      if (c === '"') quoted = !quoted;
      if (!quoted && c === '\t') return '\t';
      if (!quoted && c === '\n') break;
    }
    return ',';
  }

  // Preserve the first physical line number of each logical CSV row for error messages.
  function* readRows(text) {
    const delimiter = detectDelimiter(text);
    let line = 1, start = 1, cells = [], cell = '', quoted = false, closed = false, error = '';
    for (let i = 0; i <= text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === undefined) {
          yield { start, error: '双引号未闭合' };
          return;
        }
        if (c === '"') {
          if (text[i + 1] === '"') { cell += '"'; i++; }
          else { quoted = false; closed = true; }
        } else {
          if (c === '\n') line++;
          cell += c;
        }
      } else if (c === delimiter || c === '\n' || c === undefined) {
        cells.push(decodeCell(cell));
        cell = '';
        closed = false;
        if (c !== delimiter) {
          if (error || cells.some(v => v.trim())) yield { start, cells, error };
          start = ++line;
          cells = [];
          error = '';
        }
      } else if (closed) {
        if (c.trim()) error = '单元格结束引号后有多余字符';
      } else if (c === '"' && !cell) quoted = true;
      else cell += c;
    }
  }

  function parse(input) {
    const records = [], errors = [];
    const text = String(input ?? '').replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
    function accept(raw, location) {
      try { records.push(normalize(raw)); }
      catch (error) { errors.push(location + '，' + error.message); }
    }
    if (!text.trim()) return { records, errors: ['请先填写或导入剧目记录'] };
    if (/^\s*(?:\{|\[\s*(?:\{|\]|"|null|true|false|-?\d+(?=\s*[,\]])))/.test(text)) {
      let parsed;
      try { parsed = JSON.parse(text); }
      catch (error) {
        const line = error.message.match(/line (\d+)/)?.[1];
        return { records, errors: [(line ? '第 ' + line + ' 行，' : '') + 'JSON 格式不正确，请检查备份文件'] };
      }
      const items = Array.isArray(parsed) ? parsed : parsed?.records;
      if (!Array.isArray(items)) return { records, errors: ['JSON 备份应为数组或包含 records 数组的对象'] };
      items.forEach((item, index) => accept(item, '第 ' + (index + 1) + ' 条记录'));
      return { records, errors };
    }

    let layout;
    for (const { start, cells, error } of readRows(text)) {
      const location = '第 ' + start + ' 行';
      if (error) {
        errors.push(location + '，' + error);
        if (!layout) break;
        continue;
      }
      if (!layout) {
        const fields = cells.map(name => headers.get(name.trim().toLowerCase()));
        // A pasted evidence cell can itself be a header word such as “提审提示”.
        const fullRow = cells.length === keys.length && !fields.includes('title') &&
          statuses.has(cells[3].trim().toLowerCase());
        if (fields.some(Boolean) && !fullRow) {
          const known = fields.filter(Boolean);
          if (!fields.includes('title')) errors.push(location + '，表头缺少剧名列');
          else if (new Set(known).size !== known.length) errors.push(location + '，表头包含重复列');
          else if (fields.includes(undefined)) errors.push(location + '，表头包含无法识别的列，请参考导入模板');
          if (errors.length) break;
          layout = fields;
          continue;
        }
        if (cells.length !== 1 && cells.length !== keys.length) {
          errors.push(location + '，请带表头导入，或粘贴单列剧名或模板顺序的八列数据');
          break;
        }
        layout = keys.slice(0, cells.length);
      }
      if (cells.length !== layout.length) {
        errors.push(location + '，应有 ' + layout.length + ' 列，实际有 ' + cells.length + ' 列');
        continue;
      }
      accept(Object.fromEntries(layout.map((key, i) => [key, cells[i]])), location);
    }
    return { records, errors };
  }

  function fingerprint(entry) {
    // Distinct sources, editions and conflicting decisions must all remain searchable.
    return JSON.stringify(keys.map(key => key === 'aliases' ? [...entry.aliases].sort() : entry[key]));
  }

  function merge(existing, incoming) {
    const records = existing.map(normalize);
    const seen = new Set(records.map(fingerprint));
    const ids = new Set(records.map(entry => entry.id));
    let skipped = 0;
    for (const raw of incoming) {
      const entry = normalize(raw);
      const key = fingerprint(entry);
      if (seen.has(key)) { skipped++; continue; }
      while (ids.has(entry.id)) entry.id = newId();
      records.push(entry);
      seen.add(key);
      ids.add(entry.id);
    }
    return { records, added: incoming.length - skipped, skipped };
  }

  const api = { normalize, parse, toCSV, merge, template };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DramaRecords = api;
})(globalThis);
