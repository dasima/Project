import React from 'react';

export async function request(path, fields) {
  const response = await fetch('/api/' + path, { method: 'POST', body: new URLSearchParams(fields) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? '请求失败，请稍后重试。');
  return result;
}

export function saveFile(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function CardTitle({ Icon, title, children }) {
  return <div className="card-heading">
    <span className="card-icon"><Icon size={20} /></span>
    <div><h2>{title}</h2>{children && <p>{children}</p>}</div>
  </div>;
}

export function ErrorMessage({ error }) {
  return error ? <p className="error-message" role="alert">{error}</p> : null;
}
