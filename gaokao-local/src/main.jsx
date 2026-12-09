import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BarChart3, ClipboardList, Database, GraduationCap, ShieldCheck } from 'lucide-react';
import { Prediction } from './prediction.jsx';
import { Assessment, Cleaning } from './workflows.jsx';
import './styles.css';

const pages = [
  { id: 'predict', label: '分数预测', Icon: BarChart3, Component: Prediction },
  { id: 'assessment', label: '测评报告', Icon: ClipboardList, Component: Assessment },
  { id: 'cleaning', label: '数据清洗', Icon: Database, Component: Cleaning },
];

function currentPage() {
  return pages.find(page => '#' + page.id === location.hash)?.id ?? 'predict';
}

function App() {
  const [active, setActive] = useState(currentPage);
  const [opened, setOpened] = useState(() => new Set([currentPage()]));
  useEffect(() => {
    function navigate() {
      const next = currentPage();
      setOpened(previous => new Set(previous).add(next));
      setActive(next);
      window.scrollTo(0, 0);
    }
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);

  return <>
    <header className="topbar">
      <div className="wrap topbar-inner">
        <a className="brand" href="#predict" aria-label="择途志愿首页">
          <span className="brand-mark"><GraduationCap size={23} strokeWidth={1.8} /></span>
          <span>择途志愿</span>
        </a>
        <nav className="navigation" aria-label="主要功能">
          {pages.map(({ id, label, Icon }) => <a key={id} href={'#' + id}
            aria-current={active === id ? 'page' : undefined}><Icon size={17} />{label}</a>)}
        </nav>
        <span className="demo-status"><i /> 本地演示</span>
      </div>
    </header>
    <main className="wrap main">
      {pages.map(({ id, Component }) => opened.has(id) &&
        <div key={id} hidden={active !== id}><Component /></div>)}
    </main>
    <footer className="wrap footer">
      <span><GraduationCap size={18} /> 择途志愿</span>
      <span><ShieldCheck size={15} /> 演示数据仅供体验，正式填报以官方招生信息为准。</span>
    </footer>
  </>;
}

createRoot(document.getElementById('root')).render(<App />);
