import React, { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowRight, BarChart3, Building2, ChevronDown, Compass, Info, MapPin, Sparkles, Target } from 'lucide-react';
import { CardTitle, ErrorMessage, request } from './shared.jsx';

const initial = { province: '江苏', track: '物理类', score: '612', rank: '' };
const levels = [
  { name: '冲刺', color: 'reach', paint: '#d67b59' },
  { name: '稳妥', color: 'match', paint: '#5278a8' },
  { name: '保底', color: 'safe', paint: '#518a76' },
];
const number = new Intl.NumberFormat('zh-CN');

function Hero({ onStart }) {
  return <section className="hero" aria-labelledby="hero-title">
    <img className="hero-photo" src="/campus.jpg" alt="" fetchPriority="high" />
    <div className="hero-content">
      <p className="hero-eyebrow"><span /> 2026 高考志愿规划</p>
      <h1 id="hero-title">让每一分，<br />都有更好的去向</h1>
      <p className="hero-copy">从分数位次到专业兴趣，给自己一个有依据的选择。</p>
      <div className="hero-cta">
        <button type="button" className="button primary" onClick={onStart}>开始预测 <ArrowDown size={17} /></button>
        <a className="button hero-secondary" href="#assessment">进行测评 <ArrowRight size={17} /></a>
      </div>
    </div>
  </section>;
}

function Overview({ data }) {
  const total = data?.schools.length ?? 0;
  let stop = 0;
  const segments = levels.map(({ paint }, i) => {
    const start = stop;
    stop += total ? data.counts[i] / total * 100 : 0;
    return paint + ' ' + start + '% ' + stop + '%';
  });
  const ring = total ? 'conic-gradient(' + segments.join(', ') + ')' : '#e9edf1';
  return <section className="card overview">
    <CardTitle Icon={Target} title="预测概览">{data ? data.province + ' · ' + data.track + ' · ' + data.score + ' 分' : '提交成绩后查看预测'}</CardTitle>
    <div className="rank-summary" aria-live="polite">
      <div>
        <p className="rank-caption">{data?.estimated === false ? '填写位次' : '预估位次'}</p>
        <div className="rank-value">{data ? number.format(data.rank) : '—'} {data && <small>名</small>}</div>
        <p className="rank-details">{data?.estimated === false ? '按你输入的全省位次匹配' : '根据演示分数与位次对应关系估算'}</p>
      </div>
      <div className="ring" style={{ background: ring }} aria-label={'匹配 ' + total + ' 所院校'}>
        <div><b>{data ? total : '—'}</b><span>匹配院校</span></div>
      </div>
    </div>
    <div className="counts">{levels.map(({ name, color }, i) =>
      <div className={'count ' + color} key={color}><span><i />{name}</span><b>{data?.counts[i] ?? '—'} <small>所</small></b></div>)}
    </div>
  </section>;
}

export function Prediction() {
  const [form, setForm] = useState(initial);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [busy, setBusy] = useState(true);
  const scoreField = useRef(null);
  const formSection = useRef(null);
  useEffect(() => {
    request('predict', initial).then(setResult).catch(error => setError(error.message)).finally(() => setBusy(false));
  }, []);

  async function predict(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      setResult(await request('predict', form));
      setFilter('all');
    } catch (error) {
      setError(error.message);
    } finally {
      setBusy(false);
    }
  }

  const update = ({ target: { name, value } }) => setForm(previous => ({ ...previous, [name]: value }));
  const schools = result?.schools.filter(school => filter === 'all' || school.color === filter) ?? [];
  return <>
    <Hero onStart={() => {
      formSection.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
      scoreField.current.focus({ preventScroll: true });
    }} />
    <div className="section-heading" ref={formSection}>
      <div><h2>高考分数预测</h2><p>填写成绩，查看基于近三年模拟位次的院校梯度。</p></div>
      <span className="subtle-label"><Info size={16} /> 模拟录取数据</span>
    </div>
    <div className="prediction-grid">
      <section className="card">
        <CardTitle Icon={BarChart3} title="考生信息">可填写官方位次，优先按位次匹配院校。</CardTitle>
        <form className="predict-form" onSubmit={predict}>
          <div className="field-grid">
            <label>高考省份 <span className="select"><MapPin size={16} /><select name="province" value={form.province} onChange={update}>
              <option>江苏</option><option>广东</option><option>湖北</option>
            </select><ChevronDown size={16} /></span></label>
            <label>科类 <span className="select"><Compass size={16} /><select name="track" value={form.track} onChange={update}>
              <option>物理类</option><option>历史类</option>
            </select><ChevronDown size={16} /></span></label>
            <label>高考总分 <span className="input-unit"><input ref={scoreField} type="number" name="score" min="0" max="750" required
              value={form.score} onChange={update} placeholder="0–750" /><span>分</span></span></label>
            <label>全省位次 <small>选填</small><span className="input-unit"><input type="number" name="rank" min="1" max="2000000"
              value={form.rank} onChange={update} placeholder="留空则自动估算" /><span>名</span></span></label>
          </div>
          <ErrorMessage error={error} />
          <button type="submit" className="button primary predict-button" disabled={busy}><Sparkles size={17} />{busy ? '正在计算' : '预测院校'}<ArrowRight size={17} /></button>
        </form>
      </section>
      <Overview data={result} />
    </div>
    <section className="card school-card" aria-labelledby="school-heading">
      <div className="school-heading">
        <div className="card-heading">
          <span className="card-icon"><Building2 size={20} /></span>
          <div><h2 id="school-heading">院校预测清单</h2><p>按 2025 年模拟最低位次与考生位次的差值分组。</p></div>
        </div>
        <div className="filters" aria-label="院校梯度筛选">
          {[{ name: '全部', color: 'all' }, ...levels].map(({ name, color }) => <button type="button"
            key={color} aria-pressed={filter === color} onClick={() => setFilter(color)}>{name}</button>)}
        </div>
      </div>
      {schools.length > 0 ? <div className="table-wrap">
        <table>
          <thead><tr><th>院校</th><th>梯度</th><th>2023 最低位次</th><th>2024 最低位次</th><th>2025 最低位次</th><th>专业方向示例</th></tr></thead>
          <tbody>{schools.map(school => <tr key={school.name}>
            <td><strong>{school.name}</strong><span className="table-detail">{school.city} · {school.type}</span></td>
            <td><span className={'pill ' + school.color}><i />{school.level}</span></td>
            {school.history.map((rank, i) => <td key={i} className="numeric">{number.format(rank)}</td>)}
            <td>{school.majors}</td>
          </tr>)}</tbody>
        </table>
      </div> : <div className="empty">{busy ? '正在加载院校' : result ? '当前梯度暂无匹配的演示院校。' : '完成预测后，这里会显示匹配的院校。'}</div>}
    </section>
  </>;
}
