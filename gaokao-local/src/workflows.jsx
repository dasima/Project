import React, { useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, ClipboardList, Database, Download, FileCheck2, FileText, Info, ListChecks, Sparkles, Upload } from 'lucide-react';
import { CardTitle, ErrorMessage, request, saveFile } from './shared.jsx';

const questions = [
  '我喜欢用数据或事实验证自己的猜想。',
  '我享受动手制作、测试并改进一件作品。',
  '我喜欢用文字、图像或视频表达想法。',
  '我在小组活动中乐于倾听、协调和分工。',
  '遇到复杂问题，我愿意花时间弄清背后的原因。',
  '我愿意尝试新的工具或学习一项技术。',
  '我经常为普通事物想出不同的呈现方式。',
  '我有兴趣了解他人的感受，并帮助他们解决困难。',
];
const choices = ['很不符合', '不太符合', '一般', '比较符合', '非常符合'];
const priorities = [
  { key: 'interest', label: '专业兴趣', detail: '喜欢课程内容，愿意长期学习' },
  { key: 'career', label: '职业方向', detail: '毕业后的岗位和发展路径' },
  { key: 'city', label: '就读城市', detail: '地理位置和生活环境' },
];

function PageHeading({ Icon, title, children }) {
  return <div className="page-heading">
    <span className="page-icon"><Icon size={27} strokeWidth={1.7} /></span>
    <div><h1>{title}</h1><p>{children}</p></div>
  </div>;
}

function AssessmentReport({ report }) {
  function download() {
    const text = [
      '择途志愿 · 升学兴趣测评', '', report.title, report.summary, '', '兴趣维度（满分 100）',
      ...report.dimensions.map(({ name, score }) => name + '  ' + score), '',
      '可探索的专业', report.majors.join('、'), '', '下一步', ...report.actions.map(action => '· ' + action),
    ].join('\r\n');
    saveFile('择途志愿-测评报告.txt', text, 'text/plain;charset=utf-8');
  }

  return <section className="card report-card" aria-live="polite">
    <CardTitle Icon={FileText} title="我的升学报告">{report ? '根据本次作答生成' : '完成问卷后查看结果'}</CardTitle>
    {report ? <>
      <div className="report-intro"><h3>{report.title}</h3><p>{report.summary}</p></div>
      <div className="dimension-list">{report.dimensions.map(({ name, score }) => <div key={name} className="dimension">
        <span>{name}</span><progress max="100" value={score} aria-label={name} /><strong>{score}</strong>
      </div>)}</div>
      <h3>可探索的专业</h3>
      <div className="tags">{report.majors.map(major => <span key={major}>{major}</span>)}</div>
      <h3>下一步</h3>
      <ul className="report-actions">{report.actions.map(action => <li key={action}>{action}</li>)}</ul>
      <button className="button outline" onClick={download}><Download size={17} /> 下载报告</button>
    </> : <div className="report-placeholder">
      <span><ListChecks size={29} strokeWidth={1.6} /></span>
      <p>报告包含四个兴趣维度、可探索的专业，以及根据填报偏好生成的行动建议。</p>
    </div>}
  </section>;
}

export function Assessment() {
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState([]);
  const [priority, setPriority] = useState('');
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const last = step === questions.length;
  const active = last ? priority : answers[step];

  async function advance(event) {
    event.preventDefault();
    if (!active || busy) return;
    if (!last) {
      setStep(step + 1);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const fields = Object.fromEntries(answers.map((answer, i) => ['q' + i, answer]));
      setReport(await request('assess', { ...fields, priority }));
    } catch (error) {
      setError(error.message);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <PageHeading Icon={ClipboardList} title="升学兴趣测评">回答 8 道兴趣题并选择填报偏好，生成个人升学报告。</PageHeading>
    <div className="workflow-grid">
      <form className="card quiz" onSubmit={advance}>
        <div className="step-label"><span>{last ? '填报偏好' : '兴趣问卷'}</span><b>{step + 1} / {questions.length + 1}</b></div>
        <progress aria-label="问卷进度" max={questions.length + 1} value={step + 1} />
        <fieldset key={step} disabled={busy}>
          <legend>{last ? '填报志愿时，你最看重什么？' : questions[step]}</legend>
          {last ? priorities.map(({ key, label, detail }) => <label className="choice" key={key}>
            <input type="radio" name="priority" value={key} checked={priority === key}
              onChange={() => { setPriority(key); setReport(null); }} />
            <span>{label}<small>{detail}</small></span>
          </label>) : choices.map((label, index) => <label className="choice" key={label}>
            <input type="radio" name={'q' + step} value={index + 1} checked={answers[step] === index + 1}
              onChange={() => {
                setAnswers(previous => {
                  const next = [...previous];
                  next[step] = index + 1;
                  return next;
                });
                setReport(null);
              }} />
            <span>{label}</span>
          </label>)}
        </fieldset>
        <ErrorMessage error={error} />
        <div className="quiz-buttons">
          <button type="button" className="button outline" disabled={step === 0 || busy}
            onClick={() => { setStep(step - 1); setError(''); }}><ArrowLeft size={17} /> 上一步</button>
          <button type="submit" className="button primary" disabled={!active || busy}>
            {last ? busy ? '正在生成' : '生成报告' : '下一步'} {last ? <Sparkles size={17} /> : <ArrowRight size={17} />}
          </button>
        </div>
      </form>
      <AssessmentReport report={report} />
    </div>
  </>;
}

const sample = [
  '年份,省份,首选科目,院校名称,专业组代码,投档分,位次',
  '2025年,江苏省,物理,明川大学,01,６１８,"10,800"',
  '2025,江苏,物理类,明川大学,01,618,10800',
  '2025,江苏,物理类,海岚大学,02,615,12000',
  '2025,江苏,物理类,海岚大学,02,616,11800',
  '2025,江苏,物理,云桥师范大学,01,611,12900',
  '2025,江苏,物理,岭江学院,01,异常,19500',
].join('\n');

function csvCell(value) {
  // Prevent spreadsheet applications from evaluating untrusted text as formulas.
  const text = /^[=+\-@]/.test(value) ? "'" + value : value;
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function Cleaning() {
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const fileInput = useRef(null);

  function update(value, name = '') {
    setCsv(value);
    setFileName(name);
    setResult(null);
    setError('');
  }

  async function readFile(event) {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    setReading(true);
    try {
      if (file.size > 1_000_000) throw new Error('文件超过 1 MB，请分批处理。');
      const content = await file.text();
      if (content.includes('\uFFFD')) throw new Error('文件含有无法解码的文本，请用 UTF-8 编码另存。');
      update(content, file.name);
    } catch (error) {
      setError(error.message);
    } finally {
      setReading(false);
    }
  }

  async function clean(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setResult(null);
    try {
      setResult(await request('clean', { csv }));
    } catch (error) {
      setError(error.message);
    } finally {
      setBusy(false);
    }
  }

  function exportCsv() {
    const text = [result.columns, ...result.valid].map(row => row.map(csvCell).join(',')).join('\r\n');
    saveFile('招生数据-清洗结果.csv', '\uFEFF' + text + '\r\n', 'text/csv;charset=utf-8');
  }

  return <>
    <PageHeading Icon={Database} title="招生数据清洗">统一表头和字段格式，检查重复及冲突记录，并导出通过校验的数据。</PageHeading>
    <div className="workflow-grid cleaning-grid">
      <form className="card" onSubmit={clean}>
        <CardTitle Icon={Upload} title="导入招生数据">选择 CSV 文件，或粘贴从表格复制的数据。</CardTitle>
        <div className="import-controls">
          <input type="file" ref={fileInput} accept=".csv,.tsv,text/csv,text/tab-separated-values" hidden onChange={readFile} />
          <button className="button outline" type="button" disabled={busy || reading} onClick={() => fileInput.current.click()}><Upload size={16} /> 选择文件</button>
          <button className="button outline" type="button" disabled={busy || reading} onClick={() => update(sample)}><FileText size={16} /> 填入示例</button>
          {fileName && <span className="filename">{fileName}</span>}
        </div>
        <label className="csv-field">招生数据
          <textarea value={csv} placeholder="年份,省份,科类,院校,专业组,最低分,最低位次"
            onChange={event => update(event.target.value)} disabled={busy || reading} />
        </label>
        <ErrorMessage error={error} />
        <button type="submit" className="button primary" disabled={busy || reading || !csv.trim()}>
          <Sparkles size={17} /> {reading ? '正在读取' : busy ? '正在清洗' : '开始清洗'}
        </button>
      </form>
      <section className="card">
        <CardTitle Icon={FileCheck2} title="清洗概览">{result ? '共处理 ' + result.total + ' 条原始记录' : '提交后查看校验结果'}</CardTitle>
        <div className="counts clean-counts">
          {[
            ['可导出', result?.valid.length, 'safe'],
            ['合并重复', result?.duplicates, 'match'],
            ['待复核', result?.issues.length, 'reach'],
          ].map(([label, value, color]) => <div className={'count ' + color} key={label}><span><i />{label}</span><b>{value ?? '—'}</b></div>)}
        </div>
        <div className="import-criteria">
          <p><Check size={17} /> 统一表头别名、全角字符和省份名称</p>
          <p><Check size={17} /> 校验专业组、分数和位次</p>
          <p><Check size={17} /> 合并完全相同的记录，保留冲突供复核</p>
          <p><Info size={17} /> 支持 UTF-8，单次最多 5000 条记录</p>
        </div>
        {result && <button type="button" className="button outline" onClick={exportCsv} disabled={result.valid.length === 0}>
          <Download size={17} /> 导出清洗结果
        </button>}
      </section>
    </div>
    {result && <section className="card school-card">
      <CardTitle Icon={FileCheck2} title="清洗结果">{result.valid.length > 20 ? '预览前 20 条，导出文件包含全部可用记录。' : '仅展示通过校验的记录。'}</CardTitle>
      {result.valid.length > 0 ? <div className="table-wrap clean-table">
        <table><thead><tr>{result.columns.map(column => <th key={column}>{column}</th>)}</tr></thead>
          <tbody>{result.valid.slice(0, 20).map((row, index) => <tr key={index}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}</tbody>
        </table>
      </div> : <div className="empty">本次清洗没有可导出的记录。</div>}
      {result.issues.length > 0 && <details className="issues" open>
        <summary>待复核记录（{result.issues.length}）</summary>
        <div className="table-wrap clean-table"><table><thead><tr><th>数据序号</th><th>问题</th><th>原始内容</th></tr></thead>
          <tbody>{result.issues.map(issue => <tr key={issue.row}><td>{issue.row}</td><td>{issue.message}</td><td>{issue.raw.join(' | ')}</td></tr>)}</tbody>
        </table></div>
      </details>}
    </section>}
  </>;
}
