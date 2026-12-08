import { icon } from './icons.js';
import { safe, pageTitle, uploadBox, button, empty } from './views.js';
import { tools } from './catalog.js';

export function editorView(kind, assets, clips) {
  const options = assets.filter(asset => /^(video|image)\//.test(asset.mime));
  return `${pageTitle(tools[kind])}<div class="layout"><div class="panel stack" id="editor-form"><div class="row between"><h2 style="margin:0">素材时间线</h2><span class="hint">导出不消耗算力</span></div>
    ${uploadBox('image/*,video/*', '上传图片或视频')}
    <div class="row"><label class="field" style="flex:1"><span>素材库</span><select id="clip-asset"><option value="">选择素材</option>${options.map(asset => `<option value="${safe(asset.id)}">${safe(asset.name)}</option>`).join('')}</select></label>${button('添加', 'data-editor="add" style="align-self:end"', 'plus', 'subtle')}</div>
    <div class="clip-list">${clips.length ? clips.map((clip, index) => `<div class="clip"><div class="row between"><button type="button" class="text-button" data-clip="${index}" data-editor="preview">${icon('play', 15)}${safe(clip.name)}</button><div class="row">${button('↑', `data-clip="${index}" data-editor="up" aria-label="前移片段" ${index === 0 ? 'disabled' : ''}`, '', 'compact')}${button('↓', `data-clip="${index}" data-editor="down" aria-label="后移片段" ${index === clips.length - 1 ? 'disabled' : ''}`, '', 'compact')}${button('', `data-clip="${index}" data-editor="delete" aria-label="移除片段"`, 'trash', 'compact')}</div></div><div class="clip-controls"><label class="field">起点（秒）<input type="number" min="0" step="0.1" data-start="${index}" value="${safe(clip.start)}" ${clip.mime.startsWith('image/') ? 'disabled' : ''}></label><label class="field">${clip.mime.startsWith('image/') ? '图片时长（秒）' : '终点（秒，可选）'}<input type="number" min="0.1" step="0.1" data-end="${index}" value="${safe(clip.end)}" placeholder="默认结尾"></label></div></div>`).join('') : empty('layers','上传或选择素材后，按顺序排列片段')}
    </div><label class="field">全片字幕<input id="editor-caption" maxlength="100" placeholder="填写要叠加到视频底部的字幕"></label><details><summary>添加分段字幕</summary><label class="field">SRT 字幕<textarea id="editor-subtitles" maxlength="20000" placeholder="1&#10;00:00:00,500 --> 00:00:02,000&#10;第一条字幕"></textarea><small class="hint">粘贴 SRT 内容。分段字幕出现时优先显示。</small></label></details><label class="field">导出比例<select id="editor-ratio"><option>16:9</option><option>9:16</option><option>1:1</option></select></label><div class="form-actions">${button('导出视频', 'data-editor="export"', 'downFile', 'primary')}</div>
    </div><div class="panel stack"><h2 style="margin:0">预览与导出</h2><div class="editor-preview" id="editor-preview"><div class="blank-screen">${icon('video', 29)}<span>选择片段预览</span></div></div><div id="editor-output"></div></div></div>`;
}

function load(url, image) {
  const element = document.createElement(image ? 'img' : 'video');
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('素材加载超时')), 20000);
    element.addEventListener(image ? 'load' : 'loadeddata', () => { clearTimeout(timeout); resolve(element); }, { once: true });
    element.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('浏览器无法解码该素材')); }, { once: true });
    if (!image) { element.preload = 'auto'; element.playsInline = true; }
    element.src = url;
  });
}

function seek(video, time) {
  if (Math.abs(video.currentTime - time) < .015) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('片段定位超时')), 12000);
    video.addEventListener('seeked', () => { clearTimeout(timeout); resolve(); }, { once: true });
    video.currentTime = time;
  });
}

export function parseSubtitles(input = '') {
  const content = input.trim();
  if (!content) return [];
  const time = value => {
    const [hours, minutes, seconds, millis] = value.split(/[:,.]/).map(Number);
    return hours * 3600 + minutes * 60 + seconds + millis / 1000;
  };
  return content.replace(/\r/g, '').split(/\n\s*\n/).map((block, index) => {
    const lines = block.split('\n');
    if (/^\d+$/.test(lines[0].trim())) lines.shift();
    const interval = /^(\d{2}:[0-5]\d:[0-5]\d[,.]\d{3})\s+-->\s+(\d{2}:[0-5]\d:[0-5]\d[,.]\d{3})$/.exec(lines.shift()?.trim());
    if (!interval || !lines.length || time(interval[2]) <= time(interval[1])) throw new Error(`第 ${index + 1} 条 SRT 字幕的时间或正文无效`);
    return { from: time(interval[1]), until: time(interval[2]), lines };
  });
}

export async function renderVideo(clips, caption, subtitles, ratio, mount, onProgress) {
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream || !window.AudioContext) throw new Error('当前浏览器不支持导出，请使用 Chromium 或 Firefox');
  const audio = new AudioContext();
  const destination = audio.createMediaStreamDestination();
  const silence = audio.createConstantSource();
  silence.offset.value = 0;
  silence.connect(destination);
  const canvas = document.createElement('canvas');
  [canvas.width, canvas.height] = { '9:16': [540, 960], '1:1': [720, 720], '16:9': [960, 540] }[ratio];
  const context = canvas.getContext('2d', { alpha: false });
  const visuals = canvas.captureStream(30);
  const stream = new MediaStream([...visuals.getVideoTracks(), ...destination.stream.getAudioTracks()]);
  const mimeType = ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'].find(type => MediaRecorder.isTypeSupported(type));
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 3200000 });
  const buffers = [];
  recorder.ondataavailable = event => { if (event.data.size) buffers.push(event.data); };
  const recording = new Promise(resolve => { recorder.onstop = resolve; });
  let loaded = [];
  try {
    await audio.resume();
    silence.start();
    loaded = await Promise.all(clips.map(async clip => {
      const isImage = clip.mime.startsWith('image/');
      const element = await load(`/media/${clip.id}`, isImage);
      const start = Number(clip.start) || 0;
      const end = clip.end === '' ? (isImage ? 3 : element.duration) : Number(clip.end);
      if (!Number.isFinite(end) || start < 0 || end <= start || (!isImage && end > element.duration + .04)) throw new Error(`请调整「${clip.name}」的起止时间`);
      if (!isImage) await seek(element, start);
      return { isImage, element, start, end };
    }));
    const total = loaded.reduce((sum, clip) => sum + clip.end - clip.start, 0);
    if (total > 600) throw new Error('单次浏览器导出最多 10 分钟');
    mount.replaceChildren(canvas);
    recorder.start(250);
    let elapsed = 0;
    for (const clip of loaded) {
      const { isImage, element, start, end } = clip;
      const source = isImage ? null : audio.createMediaElementSource(element);
      source?.connect(destination);
      if (!isImage) await element.play();
      const started = performance.now();
      await new Promise((resolve, reject) => {
        let changed = performance.now();
        let prior = 0;
        const draw = () => {
          try {
            const difference = isImage ? (performance.now() - started) / 1000 : element.currentTime - start;
            if (difference > prior) { prior = difference; changed = performance.now(); }
            if (performance.now() - changed > 15000) throw new Error('素材播放停滞，无法完成导出');
            const w = isImage ? element.naturalWidth : element.videoWidth;
            const h = isImage ? element.naturalHeight : element.videoHeight;
            const scale = Math.min(canvas.width / w, canvas.height / h);
            context.fillStyle = '#09090b';
            context.fillRect(0, 0, canvas.width, canvas.height);
            context.drawImage(element, (canvas.width - w * scale) / 2, (canvas.height - h * scale) / 2, w * scale, h * scale);
            const position = elapsed + difference;
            const cue = subtitles.find(subtitle => position >= subtitle.from && position < subtitle.until);
            const lines = cue?.lines || (caption ? [caption] : []);
            if (lines.length) {
              const fontSize = Math.round(canvas.width * .042);
              context.font = `600 ${fontSize}px sans-serif`;
              context.textAlign = 'center';
              context.lineWidth = 5;
              context.strokeStyle = '#13101b';
              context.fillStyle = '#fff';
              const x = canvas.width / 2;
              for (const [index, text] of lines.entries()) {
                const y = canvas.height * .9 - (lines.length - 1 - index) * fontSize * 1.18;
                context.strokeText(text, x, y, canvas.width * .9);
                context.fillText(text, x, y, canvas.width * .9);
              }
            }
            onProgress(Math.min(100, (elapsed + difference) / total * 100));
            if (difference >= end - start || (!isImage && element.ended)) resolve();
            else setTimeout(draw, 1000 / 30);
          } catch (failure) { reject(failure); }
        };
        draw();
      });
      if (!isImage) element.pause();
      source?.disconnect();
      elapsed += end - start;
    }
    recorder.stop();
    await recording;
    const output = new Blob(buffers, { type: recorder.mimeType.split(';')[0] });
    if (!output.size) throw new Error('浏览器未生成视频数据，请增加片段时长后重试');
    return output;
  } finally {
    if (recorder.state !== 'inactive') recorder.stop();
    for (const { element, isImage } of loaded) if (!isImage) element.pause();
    stream.getTracks().forEach(track => track.stop());
    await audio.close();
  }
}
