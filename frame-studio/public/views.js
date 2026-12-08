import { icon } from './icons.js';
import { tools, models, plans, platforms } from './catalog.js';

export const safe = (value = '') => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export const media = value => {
  if (typeof value !== 'string') return '';
  if (/^\/media\/[a-z\d.-]+$/i.test(value)) return safe(value);
  try { return ['https:', 'http:'].includes(new URL(value).protocol) ? safe(value) : ''; } catch { return ''; }
};
export const formatDate = value => value ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeZone: 'Asia/Shanghai' }).format(new Date(value)) : '—';
export const dateShort = value => String(value || '').slice(0, 10);
export const num = value => Number(value || 0).toLocaleString('zh-CN');
export const statusText = { completed: '已完成', draft: '草稿', queued: '排队中', running: '进行中', failed: '失败', paid: '已支付', pending: '待支付', published: '已发布', rejected: '平台拒绝' };
export const toolIcon = (tool, size = 22) => `<span class="tool-icon ${tool.color}">${icon(tool.icon, size)}</span>`;
export const empty = (name, message) => `<div class="empty">${icon(name, 27)}<span>${safe(message)}</span></div>`;
export const pageTitle = (tool, description = tool.description) => `<div class="page-title">${toolIcon(tool, 24)}<div><h1>${safe(tool.name)}</h1><p>${safe(description)}</p></div></div>`;
export const status = value => `<span class="status ${safe(value)}">${safe(statusText[value] || value)}</span>`;
export const uploadBox = (accept = 'image/*,video/*,audio/*', title = '点击或拖拽上传素材') => `<label class="upload-box">${icon('upload', 23)}<span>${title}</span><small class="hint">单个文件最高 150 MB</small><input type="file" data-upload accept="${accept}" multiple aria-label="${title}"></label>`;
export const button = (label, action, glyph, className = '') => `<button class="button ${className}" type="button" ${action}>${glyph ? icon(glyph, 16) : ''}${label}</button>`;

export function tile(id) {
  const tool = tools[id];
  return `<button class="tool-card" data-nav="${id}">${toolIcon(tool)}<span class="tool-copy"><strong>${tool.name}</strong><small>${tool.description}</small></span>${icon('chevron', 16)}</button>`;
}

export function projectCard(job) {
  const tool = tools[job.kind];
  const art = media(job.result?.imageUrl || (job.art || tool?.art ? `/media/${job.art || tool.art}.webp` : ''));
  const duration = job.duration || (job.input?.duration && job.result?.videoUrl ? `${Math.floor(job.input.duration / 60).toString().padStart(2, '0')}:${(job.input.duration % 60).toString().padStart(2, '0')}` : '');
  return `<button class="project" data-project="${safe(job.id)}"><span class="project-cover">${art ? `<img src="${art}" alt="">` : toolIcon(tool || { icon: 'file', color: 'violet' })}<span class="project-play">${icon('play', 16)}</span>${duration ? `<span class="duration">${safe(duration)}</span>` : ''}</span><div class="project-info"><strong>${safe(job.title)}</strong><div class="project-meta"><span>${tool?.name || '发布任务'}</span>${status(job.status)}</div></div></button>`;
}

export function result(job) {
  if (!job) return empty('clapper', '任务结果会显示在这里');
  const data = job.result || {};
  const image = media(data.imageUrl);
  const video = media(data.videoUrl);
  return `<div class="stack"><div class="row between"><strong>${safe(job.title)}</strong>${status(job.status)}</div>
    ${job.demo ? '<div class="banner">演示结果 · 视频、图像或文字为示例素材</div>' : ''}
    ${job.error ? `<p class="banner">${safe(job.error)}</p>` : ''}
    ${video ? `<video class="result-preview" controls playsinline preload="metadata" src="${video}" ${image ? `poster="${image}"` : ''}></video>` : image ? `<img class="result-preview" src="${image}" alt="生成结果">` : ''}
    ${data.title ? `<strong>${safe(data.title)}</strong>` : ''}
    ${Array.isArray(data.topics) ? `<p class="muted">${data.topics.map(topic => `#${safe(topic)}`).join(' ')}</p>` : ''}
    ${data.script || data.text ? `<pre class="result-text">${safe(data.script || data.text)}</pre>` : ''}
    ${Array.isArray(data.platforms) ? data.platforms.map(item => `<div class="row between"><strong>${safe(platforms[item.platform] || item.platform)}</strong><span class="muted">${safe(statusText[item.status] || item.status)} ${safe(item.error)}</span></div>`).join('') : ''}
    ${video ? `<div class="form-actions"><a href="${video}" class="button compact" download ${video.startsWith('/') ? '' : 'target="_blank" rel="noopener"'}>${icon('downFile', 16)}${video.startsWith('/') ? '下载视频' : '打开视频'}</a></div>` : ''}
    </div>`;
}

const placeholders = {
  original: '描述主题、出镜对象、场景和画面风格，例如在海边拍摄一段旅行短片……',
  remake: '描述要保留的故事和节奏，以及需要替换的人物、道具和场景……',
  director: '写下影片目标、受众、主题、情绪和需要传达的信息……',
  avatar: '输入数字人的口播文案，或上传录音……',
  describe: '例如生成适合小红书发布的图片描述……',
  imagine: '描述想要的画面、构图、光线和色彩……',
};

export function generator(kind, connected, demo, job) {
  const tool = tools[kind];
  const videoMode = ['original', 'remake', 'director'].includes(kind);
  const assetMode = ['original', 'remake', 'avatar', 'describe'].includes(kind);
  const accepted = { original: 'image/*,video/*,audio/*', remake: 'video/*', avatar: 'image/*,video/*,audio/*', describe: 'image/*' };
  const labels = { original: '创作需求', remake: '复刻需求', director: '导演需求', avatar: '口播文案', describe: '描述要求', imagine: '图像提示词' };
  return `${pageTitle(tool)}<div class="layout"><form id="generator" class="panel stack" data-kind="${kind}">
    ${connected ? '' : `<p class="banner">${icon('info', 16)}${demo ? '演示模式 · 使用示例结果预览流程' : '生成接口待配置'}</p>`}
    ${kind === 'remake' ? `<label class="field">参考视频链接<input name="url" placeholder="粘贴短视频分享链接或分享文案"></label><div class="form-actions">${button('解析链接', 'data-action="resolve"', 'link', 'subtle')}<span class="hint">也可直接上传参考视频</span></div>` : ''}
    <label class="field">${labels[kind]}<textarea name="prompt" placeholder="${placeholders[kind]}" maxlength="6000" ${['avatar','describe'].includes(kind) ? '' : 'required'}></textarea></label>
    ${assetMode ? `<div class="field"><span>${kind === 'avatar' ? '人物与录音素材' : '参考素材'}</span>${uploadBox(accepted[kind])}<div class="upload-list" id="selection"></div><details><summary>从素材库选择</summary><div class="upload-list" id="asset-picker"></div></details></div>` : ''}
    ${videoMode ? `<div class="form-grid"><label class="field">生成模型<select name="model">${Object.entries(models).map(([key, label]) => `<option value="${key}" ${key === 'seed-2-fast' ? 'selected' : ''}>${label}</option>`).join('')}</select></label><label class="field">画面比例<select name="ratio"><option>9:16</option><option>16:9</option><option>1:1</option></select></label><label class="field">视频时长<select name="duration">${(kind === 'director' ? [180, 240, 300] : [5, 8, 10, 12]).map(seconds => `<option value="${seconds}">${seconds >= 60 ? `${seconds / 60} 分钟` : `${seconds} 秒`}</option>`).join('')}</select></label></div>` : ''}
    <div class="form-actions"><button class="button primary" type="submit">${icon('spark', 16)}${kind === 'describe' ? '生成文案' : kind === 'imagine' ? '生成图片' : '提交生成'}</button>${kind === 'director' ? button('先写导演脚本', 'data-action="script"', 'file', 'subtle') : ''}<span class="hint">${tool.cost ? `生成消耗 ${tool.cost} 算力` : '不消耗平台算力'}</span></div>
  </form><aside class="panel"><h2>任务结果</h2><div id="task-result">${result(job)}</div></aside></div>`;
}

export function publishView(sources, connected, job) {
  return `${pageTitle({ name: '发布中心', icon: 'send', color: 'blue', description: '准备封面、标题和话题，并分发至已授权平台' })}<div class="layout"><form id="publish" class="panel stack">
  ${connected ? '' : `<p class="banner">${icon('info', 16)}多平台发布接口待配置，可预览发布素材</p>`}
  <label class="field">选择视频<select name="sourceId" required><option value="">请选择素材库视频或已完成作品</option>${sources.map(source => `<option value="${safe(source.id)}">${safe(source.title || source.name)}</option>`).join('')}</select></label>
  <div class="form-actions">${button('生成封面、标题和话题', 'data-action="package"', 'spark', 'subtle')}</div>
  <label class="field">发布标题<input name="title" required maxlength="120" placeholder="输入发布标题"></label><label class="field">话题<input name="topics" maxlength="300" placeholder="用空格分隔多个话题"></label>
  <div class="field"><span>发布平台</span><div class="platforms">${Object.entries(platforms).map(([id, label]) => `<label><input type="checkbox" name="platform" value="${id}"> ${label}</label>`).join('')}</div></div>
  <div class="form-actions"><button class="button primary" type="submit">${icon('send', 16)}提交分发</button></div>
  </form><aside class="panel"><h2>发布结果</h2><div id="task-result">${result(job)}</div></aside></div>`;
}

export function assetsView(assets, filter, query) {
  const names = { all: '全部素材', video: '视频', image: '图片', audio: '音频' };
  const display = assets.filter(asset => (filter === 'all' || asset.mime.startsWith(`${filter}/`)) && asset.name.toLowerCase().includes(query.toLowerCase()));
  return `<div class="row between wrap"><div class="tabs">${Object.entries(names).map(([key, name]) => `<button class="tab ${key === filter ? 'active' : ''}" data-filter="${key}">${name}</button>`).join('')}</div></div>
  ${display.length ? `<div class="asset-grid">${display.map(asset => `<article class="asset"><button class="project-cover" style="width:100%;border:0" aria-label="预览 ${safe(asset.name)}" data-asset="${safe(asset.id)}">${asset.mime.startsWith('image/') ? `<img src="/media/${safe(asset.id)}" alt="">` : toolIcon({ icon: asset.mime.startsWith('audio/') ? 'music' : 'video', color: 'violet' }, 23)}</button><div class="asset-info"><strong>${safe(asset.name)}</strong><div class="project-meta"><span>${(asset.size / 1024 / 1024).toFixed(2)} MB</span><button class="text-button" type="button" aria-label="删除 ${safe(asset.name)}" data-remove="${safe(asset.id)}">${icon('trash', 15)}</button></div></div></article>`).join('')}</div>` : empty('folder', '没有符合条件的素材')}`;
}

export function table(head, rows, fallback) {
  if (!rows.length) return empty('file', fallback);
  return `<div class="table-wrap"><table><thead><tr>${head.map(cell => `<th scope="col">${cell}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

export function ordersTable(orders, admin = false) {
  return table(['套餐', ...(admin ? ['邮箱'] : []), '金额', '状态', '创建时间', ...(admin ? ['操作'] : [])], orders.map(order => [plans[order.plan]?.name || safe(order.plan), ...(admin ? [safe(order.email)] : []), `¥${(order.amount / 100).toFixed(2)}`, status(order.status), formatDate(order.created), ...(admin ? [order.status === 'pending' ? button('确认已收款', `data-settle="${safe(order.id)}"`, 'check', 'compact') : '—'] : [])]), '暂无订单');
}
