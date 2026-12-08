import { createHmac, timingSafeEqual } from 'node:crypto';
import { models, tools } from './public/catalog.js';

const env = process.env;
const seedBase = env.SEED_BASE_URL?.replace(/\/$/, '');
const seedKey = env.SEED_API_KEY;
const modelIds = {
  'seed-2-mini': env.SEED_MODEL_2_MINI, 'seed-2-fast': env.SEED_MODEL_2_FAST,
  'seed-25': env.SEED_MODEL_25, 'seed-25-flash': env.SEED_MODEL_25_FLASH,
};
const gateway = env.STUDIO_GATEWAY_URL?.replace(/\/$/, '');
const gatewayKey = env.STUDIO_GATEWAY_KEY;
const gatewayActions = new Set((env.STUDIO_GATEWAY_ACTIONS || '').split(',').map(action => action.trim()));
const usesGateway = action => Boolean(gateway && gatewayKey && gatewayActions.has(action));
const seedReady = Boolean(seedBase && seedKey);
const mediaReady = Boolean(env.PUBLIC_BASE_URL && env.MEDIA_SIGNING_SECRET);

export function integration(kind, input = {}) {
  if (kind === 'resolve' && isDirectVideo(input.url)) return 'local';
  if (usesGateway(kind) && ((!input.assets?.length && !input.source?.assetId && !input.cover) || mediaReady)) return 'gateway';
  if (!seedReady) return '';
  if (kind === 'original' && env.SEED_TEXT_MODEL && modelIds[input.model] && (!input.assets?.length || mediaReady)) return 'seed';
  if (kind === 'remake' && modelIds[input.model] && (input.referenceUrl || mediaReady && input.assets?.some(asset => asset.mime.startsWith('video/')))) return 'seed';
  if (kind === 'script' && env.SEED_TEXT_MODEL) return 'seed';
  if (kind === 'describe' && env.SEED_TEXT_MODEL && mediaReady) return 'seed';
  if (kind === 'imagine' && env.SEED_IMAGE_MODEL) return 'seed';
  if (kind === 'package' && env.SEED_IMAGE_MODEL && env.SEED_TEXT_MODEL) return 'seed';
  return '';
}

export function capabilities() {
  return Object.fromEntries([...Object.keys(tools), 'script', 'resolve', 'package', 'publish'].map(kind => [kind,
    Boolean(integration(kind, { model: Object.keys(modelIds).find(key => modelIds[key]), referenceUrl: 'https://example.com/video.mp4' }))]));
}

function sign(id, expires) {
  return createHmac('sha256', env.MEDIA_SIGNING_SECRET).update(`${id}.${expires}`).digest('base64url');
}
export function signedMedia(id) {
  if (!mediaReady) throw new Error('服务端尚未配置可供供应商访问的素材地址');
  const expires = Date.now() + 48 * 3600000;
  return new URL(`/media/${id}?expires=${expires}&signature=${sign(id, expires)}`, env.PUBLIC_BASE_URL).href;
}
export function validMedia(id, expires, signature) {
  if (!mediaReady || !signature || !/^\d{13}$/.test(expires || '') || Number(expires) < Date.now()) return false;
  const expected = sign(id, expires);
  return signature.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

async function request(base, key, path, body, id) {
  const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (id) headers['Idempotency-Key'] = id;
  let response;
  try {
    response = await fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(45000), redirect: 'error',
    });
  } catch { throw Object.assign(new Error('供应商暂时无法访问'), { retryable: true }); }
  if (!response.ok) throw Object.assign(new Error(`供应商返回 HTTP ${response.status}`), { retryable: response.status === 429 || response.status >= 500 });
  return response.json();
}

const seed = (path, body, id) => request(seedBase, seedKey, path, body, id);
const viaGateway = (path, body, id) => request(gateway, gatewayKey, path, body, id);

async function chat(prompt, asset, id) {
  const content = asset ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: signedMedia(asset.id) } }] : prompt;
  const data = await seed('/chat/completions', { model: env.SEED_TEXT_MODEL, messages: [{ role: 'user', content }] }, id);
  const output = data.choices?.[0]?.message?.content;
  if (typeof output !== 'string' || !output.trim()) throw new Error('文案接口未返回文本');
  return output;
}

export function httpUrl(value) {
  try { return ['https:', 'http:'].includes(new URL(value).protocol) ? value : ''; } catch { return ''; }
}

export function isDirectVideo(value) {
  if (!httpUrl(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && /\.(mp4|webm|mov)$/i.test(url.pathname);
}

async function image(prompt, id) {
  const data = await seed('/images/generations', { model: env.SEED_IMAGE_MODEL, prompt, response_format: 'url', watermark: true }, id);
  const imageUrl = httpUrl(data.data?.[0]?.url);
  if (!imageUrl) throw new Error('图像接口未返回图片');
  return imageUrl;
}

const mediaReference = asset => {
  const type = `${asset.mime.split('/')[0]}_url`;
  const role = { image_url: 'reference_image', video_url: 'reference_video', audio_url: 'reference_audio' }[type];
  return { type, role, [type]: { url: signedMedia(asset.id) } };
};

export async function startRemote(job, input, provider) {
  if (provider === 'local' && job.kind === 'resolve') return { result: { videoUrl: input.url } };
  if (provider === 'gateway') {
    const assets = (input.assets || []).map(asset => ({ ...asset, url: signedMedia(asset.id) }));
    const cover = input.cover ? { ...input.cover, url: signedMedia(input.cover.id) } : undefined;
    const source = input.source ? { ...input.source, videoUrl: input.source.assetId ? signedMedia(input.source.assetId) : input.source.videoUrl } : undefined;
    return processGateway(await viaGateway('/jobs', { id: job.id, workspaceId: job.user_id, kind: job.kind, input: { ...input, assets, cover, source } }, job.id), job.kind);
  }
  const { prompt, model, ratio, duration, assets } = input;
  if (job.kind === 'original' || job.kind === 'remake') {
    const original = job.kind === 'original';
    const script = original ? await chat(`将以下需求写成可直接用于${duration}秒短视频的中文脚本，包含画面、动作、机位及旁白，保留其事实设定。\n${prompt}`, undefined, `${job.id}-script`) : '';
    const direction = original ? `${prompt}\n${script}` : `参照示例视频的故事结构、镜头节奏和转场时机，按以下需求重新生成画面。\n${prompt}`;
    const content = [{ type: 'text', text: direction }, ...assets.map(mediaReference)];
    if (!original && input.referenceUrl) content.push({ type: 'video_url', role: 'reference_video', video_url: { url: input.referenceUrl } });
    const data = await seed('/contents/generations/tasks', { model: modelIds[model], content, ratio, duration }, job.id);
    if (!data.id) throw new Error('生成接口未返回任务编号');
    return { remoteId: data.id, result: { script, model: models[model] } };
  }
  if (job.kind === 'script') {
    const script = await chat(`为时长${duration}秒的影片创作导演方案，列出时间线、分镜、视觉风格、对白及音效。\n${prompt}`, undefined, job.id);
    return { result: { script } };
  }
  if (job.kind === 'describe') {
    const text = await chat(prompt || '描述这张图片并生成一段适合社交媒体发布的中文文案。', assets[0], job.id);
    return { result: { text } };
  }
  if (job.kind === 'imagine') return { result: { imageUrl: await image(prompt, job.id) } };
  const text = await chat(`为短视频「${input.source.title}」生成中文标题与话题。只返回 JSON，字段 title 为短标题，topics 为字符串数组。`, undefined, `${job.id}-text`);
  const details = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''));
  const imageUrl = await image(`为以下短视频标题设计一张高质量短视频封面，图内无需文字。${details.title}`, `${job.id}-image`);
  return { result: { title: String(details.title || ''), topics: Array.isArray(details.topics) ? details.topics.map(String) : [], imageUrl } };
}

function processGateway(data, kind) {
  if (data.status === 'failed') throw new Error(String(data.error || '供应商任务失败').slice(0, 240));
  if (['queued', 'running'].includes(data.status) && data.id) return { remoteId: String(data.id) };
  const result = data.result;
  if (data.status !== 'completed' || !result || typeof result !== 'object') throw new Error('网关未返回有效任务结果');
  if (['original', 'remake', 'director', 'avatar'].includes(kind) && !httpUrl(result.videoUrl)) throw new Error('网关未返回视频地址');
  if (kind === 'resolve' && !httpUrl(result.videoUrl)) throw new Error('网关未解析出可用视频');
  if (kind === 'publish' && !Array.isArray(result.platforms)) throw new Error('网关未返回平台发布状态');
  return { result };
}

export async function checkRemote(job, provider) {
  if (provider === 'gateway') return processGateway(await viaGateway(`/jobs/${encodeURIComponent(job.remote_id)}`), job.kind);
  const data = await seed(`/contents/generations/tasks/${encodeURIComponent(job.remote_id)}`);
  if (['failed', 'expired', 'cancelled'].includes(data.status)) throw new Error(`视频生成${data.status === 'failed' ? '失败' : '已结束'}`);
  if (['queued', 'running', 'pending'].includes(data.status)) return { remoteId: job.remote_id };
  const videoUrl = httpUrl(data.content?.video_url);
  if (data.status !== 'succeeded' || !videoUrl) throw new Error('生成接口未返回有效视频');
  return { result: { ...JSON.parse(job.result || '{}'), videoUrl } };
}
