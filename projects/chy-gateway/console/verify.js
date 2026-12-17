// Reports stay in this browser tab. Only known local aliases and a count go to /verify.
const verificationView = (() => {
  const modelName = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
  const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
  const safeInt = v => v === null || Number.isSafeInteger(v);
  const number = v => v === null || Number.isFinite(v);
  const flag = v => typeof v === 'boolean';
  const text = v => typeof v === 'string' && modelName.test(v);
  const group = v => v && typeof v === 'object' && !Array.isArray(v);
  const percentages = v => number(v) && (v === null || v <= 1);
  const costSource = v => ['configured', 'invoice', 'unknown'].includes(v);
  let source = '预载样本', lastReport = null, running = false, feedback = '', draws = 0;
  let chosen = null, samples = 3, tab = 'models', filter = '';

  // Validate dimensions and types before building markup. Imported reports are data only.
  function valid(report) {
    if (!group(report) || report.version !== 1 || report.currency !== 'CNY' ||
        !['mock', 'live'].includes(report.mode) || !flag(report.ok) ||
        typeof report.generated_at !== 'string' || report.generated_at.length > 48 ||
        !Number.isFinite(Date.parse(report.generated_at)) ||
        !Number.isInteger(report.planned) || report.planned < 1 || report.planned > 100 ||
        !Array.isArray(report.requests) || !report.requests.length || report.requests.length > report.planned ||
        !Array.isArray(report.models) || !report.models.length || report.models.length > report.requests.length ||
        !group(report.wallet) || !flag(report.wallet.ok) || !safeInt(report.wallet.delta_micro) ||
        !safeInt(report.wallet.held_micro) || !group(report.terms)) return false;
    const stats = item => group(item) && flag(item.billing_ok) &&
      Number.isInteger(item.attempted) && item.attempted > 0 && item.attempted <= 100 &&
      Number.isInteger(item.succeeded) && item.succeeded >= 0 && item.succeeded <= item.attempted &&
      Number.isFinite(item.success_rate) && Math.abs(item.success_rate - item.succeeded / item.attempted) < 1e-8 &&
      number(item.p95_ms) && item.p95_ms >= 0 && percentages(item.gross_margin) && costSource(item.cost_source) &&
      ['revenue_micro', 'cost_micro', 'gross_profit_micro', 'net_profit_micro', 'overhead_micro',
        'payment_fees_micro'].every(k => safeInt(item[k]));
    if (!stats(report.summary) || report.summary.attempted !== report.requests.length) return false;
    const counts = new Map();
    for (const row of report.requests) {
      if (!group(row) || !text(row.model) || !flag(row.success) || !flag(row.billing_ok) ||
          !(row.request_id === null || (typeof row.request_id === 'string' && uuid.test(row.request_id))) ||
          !Number.isFinite(row.elapsed_ms) || row.elapsed_ms < 0 ||
          !['expected_micro', 'charged_micro', 'cost_micro', 'input_tokens', 'output_tokens', 'http_status'].every(k => safeInt(row[k])) ||
          ![row.error, row.billing_error, row.settlement_status].every(v => v === null || text(v))) return false;
      counts.set(row.model, (counts.get(row.model) || 0) + 1);
    }
    for (const m of report.models) {
      if (!stats(m) || !text(m.model) || counts.get(m.model) !== m.attempted) return false;
      counts.delete(m.model);
    }
    return !counts.size;
  }

  const pct = value => value === null ? '—' : (value * 100).toLocaleString('zh-CN', {maximumFractionDigits: 2}) + '%';
  const ms = value => value === null ? '—' : value.toLocaleString('zh-CN', {maximumFractionDigits: 2}) + ' ms';
  const cash = value => value === null ? '—' : esc(String(money(value)));
  const check = (ok, yes = '通过', no = '待核对') =>
    `<span class="verify-check ${ok ? 'verify-pass' : 'verify-warn'}">${ok ? icon('CheckCircle2', 14) : icon('Activity', 14)}${ok ? yes : no}</span>`;
  const styleCost = r => r.mode === 'mock' ? '模拟成本' :
    r.summary.cost_source === 'invoice' ? '账单成本' : '预估成本';
  const date = value => new Date(value).toLocaleString('zh-CN', {hour12: false});

  function controls(models) {
    if (state.mode !== 'mock' || !models.length) {
      return `<div class="panel verify-notice">${icon('Activity')}<div>${state.mode === 'live' ?
        '真实调用需在终端明确设置预算。可导入验证程序生成的 JSON 报告。' :
        '当前可查看本地报告。连接模拟网关后可发起新一轮验证。'}</div></div>`;
    }
    return `<div class="panel verify-config">
      <div class="verify-tools">
        <details class="verify-picker">
          <summary>选择模型 <b data-selected></b> ${icon('ChevronDown', 15)}</summary>
          <div class="verify-menu">
            <div class="verify-menu-head">验证模型<button data-all>全选</button></div>
            ${models.map((id, i) => `<label><input type="checkbox" value="${i}" ${chosen.has(id) ? 'checked' : ''}>${esc(id)}</label>`).join('')}
          </div>
        </details>
        <label class="verify-count">每个模型 <select data-samples aria-label="每个模型的验证次数">
          ${[1,2,3,4,5].map(n => `<option value="${n}" ${samples === n ? 'selected' : ''}>${n} 次</option>`).join('')}
        </select></label>
        <span class="verify-plan" data-plan></span>
      </div>
      <button class="btn primary" data-run>${running ? icon('RefreshCw', 16) + ' 正在验证…' : icon('Play', 16) + ' 开始验证'}</button>
    </div>`;
  }

  function overview(r) {
    const s = r.summary;
    const metrics = [
      ['请求成功率', pct(s.success_rate), `成功 ${s.succeeded} / ${s.attempted} 次`],
      ['P95 响应时间', ms(s.p95_ms), '按成功请求的完整耗时统计'],
      ['毛利率', pct(s.gross_margin), `毛利 ${cash(s.gross_profit_micro)}`],
      ['计费核对', check(s.billing_ok, '核对通过'), `钱包变动额 ${cash(r.wallet.delta_micro)}`]
    ];
    const kind = r.mode === 'mock' ? '本地模拟' : '真实环境记录';
    return `<div class="verify-context"><div><span class="verify-source">${kind}</span> ${source} · ${esc(date(r.generated_at))}</div>
        <span>${r.mode === 'mock' ? '模拟费率和延迟仅供联调' :
          s.cost_source === 'invoice' ? '按导入的账单金额核算' : '采购价取自配置，实际费用以账单为准'}</span></div>
      ${r.ok ? '' : `<div class="verify-alert" role="status">本次执行 ${s.attempted} / ${r.planned} 次，存在失败或待核对项。请查看请求明细与钱包变动。</div>`}
      <div class="panel verify-metrics">${metrics.map(([name, value, foot]) =>
        `<div><span>${name}</span><strong>${value}</strong><small>${foot}</small></div>`).join('')}</div>`;
  }

  function table(r) {
    const detail = tab === 'requests';
    const body = detail ? r.requests.filter(row => !filter || row.model === filter) : r.models;
    const columns = detail ? ['模型 / 请求 ID','HTTP','耗时','输入 / 输出','应扣','实扣',styleCost(r),'核对结果'] :
      ['模型','成功 / 总数','成功率','P95 耗时','实扣收入',styleCost(r),'毛利率','计费核对'];
    const content = body.map((row, i) => {
      if (detail) {
        const reason = row.billing_error || row.error;
        return `<tr><td>${esc(row.model)}<small class="verify-id">${esc(row.request_id || '无请求 ID')}</small></td>
          <td>${row.http_status ?? '—'}</td><td>${ms(row.elapsed_ms)}</td>
          <td>${row.input_tokens ?? '—'} / ${row.output_tokens ?? '—'}</td><td>${cash(row.expected_micro)}</td>
          <td>${cash(row.charged_micro)}</td><td>${cash(row.cost_micro)}</td><td>
          ${check(row.billing_ok, '通过') }${reason ? `<small class="verify-issue">${esc(reason)}</small>` : ''}</td></tr>`;
      }
      return `<tr><td><button class="verify-model" data-index="${i}">${esc(row.model)} ${icon('ArrowUpRight', 14)}</button></td>
        <td>${row.succeeded} / ${row.attempted}</td><td>${pct(row.success_rate)}</td><td>${ms(row.p95_ms)}</td>
        <td>${cash(row.revenue_micro)}</td><td>${cash(row.cost_micro)}</td>
        <td class="${row.gross_margin < 0 ? 'verify-issue' : ''}">${pct(row.gross_margin)}</td><td>${check(row.billing_ok)}</td></tr>`;
    }).join('');
    const s = r.summary;
    return `<div class="panel verify-results">
      <div class="verify-tabs"><div>
        <button data-tab="models" aria-pressed="${!detail}">模型对比</button>
        <button data-tab="requests" aria-pressed="${detail}">请求明细</button></div>
        ${detail ? `<select data-model-filter aria-label="筛选明细模型"><option value="">全部模型</option>
          ${r.models.map(m => `<option ${filter === m.model ? 'selected' : ''}>${esc(m.model)}</option>`).join('')}</select>` :
          `<span>${r.models.length} 个模型</span>`}
      </div>
      <div class="table-wrap"><table><thead><tr>${columns.map(c => `<th>${c}</th>`).join('')}</tr></thead>
        <tbody>${content}</tbody></table></div>
      <div class="verify-bottom">
        <span>整批实扣 <b>${cash(s.revenue_micro)}</b></span><span>${styleCost(r)} <b>${cash(s.cost_micro)}</b></span>
        <span>手续费 <b>${cash(s.payment_fees_micro)}</b></span><span>分摊成本 <b>${cash(s.overhead_micro)}</b></span>
        <span>样本收益 <b>${cash(s.net_profit_micro)}</b></span>
      </div></div>
      <p class="verify-note">${r.wallet.ok ? '钱包变动与逐笔实扣一致。' : '钱包变动不符或余额查询未完成，请核对是否有并行消费。'}
        样本收益已扣除报告中的采购、手续费和分摊成本。金额未知时显示 —。</p>`;
  }

  function saveReport(report) {
    const blob = new Blob([JSON.stringify(report, null, 2)], {type:'application/json'});
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'chy-' + report.mode + '-' + new Date(report.generated_at).toISOString().replace(/[:.]/g, '-') + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  return function draw(root) {
    const runId = ++draws;
    const models = [...new Set((state.models || []).map(m => m.id).filter(text))];
    if (!chosen && models.length) chosen = new Set(models);
    if (chosen) chosen = new Set([...chosen].filter(id => models.includes(id)));
    const report = valid(state.report) ? state.report : null;
    if (report !== lastReport) {
      lastReport = report;
      source = '预载样本';
      tab = 'models';
      filter = '';
    }
    root.innerHTML = `<div class="verify-page" aria-busy="${running}">
      <div class="page-head"><div><h1>运营验证</h1><p>查看模型稳定性、采购成本、计费结果和样本收益</p></div>
        <div class="verify-actions">
          <input hidden type="file" accept=".json,application/json" data-file>
          <button class="btn" data-import ${running ? 'disabled' : ''}>${icon('Upload', 16)} 导入报告</button>
          <button class="btn" data-save ${report ? '' : 'disabled'}>${icon('Download', 16)} 下载报告</button>
        </div></div>
      ${controls(models)}
      <div class="verify-feedback" role="status" aria-live="polite"></div>
      ${report ? overview(report) + '<div data-table></div>' :
        `<div class="panel verify-empty">${icon('Activity', 30)}<h2>暂无验证报告</h2>
          <p>${state.mode === 'mock' ? '选择模型开始验证，也可导入 JSON 报告。' : '导入验证程序生成的 JSON 文件，在本机查看结果。'}</p></div>`}
    </div>`;
    const view = root.querySelector('.verify-page');
    const find = selector => view.querySelector(selector);
    const notify = message => { find('.verify-feedback').textContent = message; };
    notify(running ? '正在逐笔验证并等待结算。下方保留上次结果。' : feedback);
    function setReport(data, label) {
      state.report = lastReport = data;
      source = label;
      tab = 'models';
      filter = '';
      feedback = '';
    }
    function updateTable() {
      const container = find('[data-table]');
      if (!container) return;
      container.innerHTML = table(report);
      container.querySelectorAll('[data-tab]').forEach(button => button.onclick = () => {
        tab = button.dataset.tab;
        filter = '';
        updateTable();
      });
      container.querySelectorAll('[data-index]').forEach(button => button.onclick = () => {
        filter = report.models[Number(button.dataset.index)].model;
        tab = 'requests';
        updateTable();
      });
      const select = find('[data-model-filter]');
      if (select) select.onchange = () => { filter = select.value; updateTable(); };
    }
    updateTable();
    find('[data-save]').onclick = () => { if (report) saveReport(report); };
    const file = find('[data-file]');
    find('[data-import]').onclick = () => { file.value = ''; file.click(); };
    file.onchange = async () => {
      const input = file.files[0];
      if (!input || running) return;
      try {
        if (input.size > 2_000_000 || !input.name.toLowerCase().endsWith('.json')) throw Error();
        const raw = JSON.parse((await input.text()).replace(/^\uFEFF/, ''), (key, value) => {
          if (['__proto__', 'prototype', 'constructor'].includes(key) ||
              /(?:password|api[_-]?key|secret|authorization|access[_-]?token)/i.test(key)) throw Error();
          return value;
        });
        if (!valid(raw)) throw Error();
        if (runId !== draws || !view.isConnected || running) return;
        setReport(raw, '已导入 · 历史记录');
        draw(root);
        toast('已在本地读取报告');
      } catch {
        notify('无法导入。请选择 2 MB 以内、由验证程序生成且不含密钥的 JSON 报告。');
      }
    };
    const run = find('[data-run]');
    if (!run) return;
    const picker = find('.verify-picker');
    const boxes = [...picker.querySelectorAll('input')];
    const counts = find('[data-samples]');
    const all = find('[data-all]');
    function updateSelection() {
      chosen = new Set(boxes.filter(box => box.checked).map(box => models[Number(box.value)]));
      samples = Number(counts.value);
      all.textContent = chosen.size === models.length ? '清空' : '全选';
      find('[data-selected]').textContent = chosen.size + ' / ' + models.length;
      const total = samples * chosen.size;
      find('[data-plan]').textContent = '共 ' + total + ' 次模拟请求' + (total > 100 ? '，单批最多 100 次' : '');
      run.disabled = running || !chosen.size || total > 100;
      counts.disabled = all.disabled = running;
      boxes.forEach(box => box.disabled = running);
    }
    all.onclick = () => {
      const checked = chosen.size !== models.length;
      boxes.forEach(box => box.checked = checked);
      updateSelection();
    };
    boxes.forEach(box => box.onchange = updateSelection);
    counts.onchange = updateSelection;
    view.addEventListener('click', e => { if (!picker.contains(e.target)) picker.open = false; });
    picker.onkeydown = e => { if (e.key === 'Escape') picker.open = false; };
    updateSelection();
    run.onclick = async () => {
      if (!chosen.size || state.mode !== 'mock' || running) return;
      const body = JSON.stringify({models: [...chosen], samples});
      running = true;
      feedback = '';
      draw(root);
      try {
        const data = await api('/verify', {method: 'POST', headers: {'Content-Type': 'application/json'}, body});
        if (!valid(data) || data.mode !== 'mock') throw Error('未收到有效的模拟报告。');
        setReport(data, '最近一次验证');
        await balance().catch(() => toast('报告已保存，请稍后刷新余额'));
        toast(data.ok ? '模拟验证完成' : '验证结束，有待核对项');
      } catch (err) {
        feedback = typeof err?.message === 'string' && err.message.length <= 160 ?
          err.message : '验证失败，请确认网关和结算服务已启动。';
      } finally {
        running = false;
        // A completed probe must not replace the user's current page after navigation.
        if (root.querySelector('.verify-page')) draw(root);
      }
    };
  };
})();

async function renderVerify(root) {
  verificationView(root);
}
