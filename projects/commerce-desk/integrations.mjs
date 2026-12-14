import { createHash, timingSafeEqual } from 'node:crypto';
import { demoSuggestion } from './demo.mjs';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const platforms = { pdd: '拼多多', douyin: '抖店' };

export function secretMatches(actual, expected) {
  if (!expected || typeof actual !== 'string') return false;
  const digest = value => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

function urlSetting(value) {
  if (!value) return '';
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('接入地址必须是有效的 HTTP 或 HTTPS 服务地址。');
  }
  return url.href.replace(/\/+$/, '');
}

async function request(url, { token, method = 'GET', body, timeout = 12_000, label }) {
  try {
    const response = await fetch(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
      headers: {
        accept: 'application/json',
        authorization: 'Bearer ' + token,
        ...(body && { 'content-type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Upstream HTTP ' + response.status);
    return await response.json();
  } catch (error) {
    if (error.name === 'TimeoutError') throw new HttpError(504, label + '响应超时，请重试。');
    throw new HttpError(502, label + '暂不可用，请检查接入配置。');
  }
}

export function setupIntegrations(env, demo) {
  const difyUrl = urlSetting(env.DIFY_BASE_URL);
  const difyReady = Boolean(difyUrl && env.DIFY_API_KEY);
  const channels = Object.fromEntries(Object.keys(platforms).map(platform => {
    const prefix = platform.toUpperCase();
    return [platform, {
      url: urlSetting(env[prefix + '_GATEWAY_URL']),
      token: env[prefix + '_GATEWAY_TOKEN'],
      incoming: env[prefix + '_WEBHOOK_TOKEN'],
      sendEnabled: env[prefix + '_SEND_ENABLED'] !== 'false',
    }];
  }));
  const connected = platform => Boolean(channels[platform].url && channels[platform].token);
  const canSend = platform => connected(platform) && channels[platform].sendEnabled;

  return {
    status: {
      mode: demo ? 'demo' : 'live',
      dify: difyReady ? 'configured' : demo ? 'demo' : 'pending',
      channels: Object.entries(platforms).map(([id, name]) => ({
        id, name, outbound: demo ? 'demo' : canSend(id) ? 'configured' : 'manual',
        inbound: demo ? 'demo' : channels[id].incoming ? 'configured' : 'pending',
        order: demo ? 'demo' : connected(id) ? 'configured' : 'pending',
      })),
    },
    accepts(platform, authorization) {
      const token = channels[platform]?.incoming;
      return !demo && token && secretMatches(authorization, 'Bearer ' + token);
    },
    async send(record, text, clientMessageId) {
      if (demo) return { id: clientMessageId, at: new Date().toISOString() };
      if (!canSend(record.platform)) {
        throw new HttpError(409, '渠道发送尚未配置，请复制回复到平台后台发送。');
      }
      const { url, token } = channels[record.platform];
      const result = await request(url + '/messages', {
        method: 'POST', token, label: platforms[record.platform] + '消息服务',
        body: { shopId: record.shopId, conversationId: record.externalId, text, clientMessageId },
      });
      if (typeof result?.id !== 'string' || !result.id.trim() || result.id.length > 150 ||
          typeof result.at !== 'string' || !Number.isFinite(Date.parse(result.at))) {
        throw new HttpError(502, '平台未返回可确认的发送回执，请用原发送记录重试。');
      }
      return { id: result.id, at: new Date(result.at).toISOString() };
    },
    async order(record) {
      if (demo || !connected(record.platform)) return record.order;
      const { url, token } = channels[record.platform];
      return request(url + '/orders/' + encodeURIComponent(record.order.id) + '?' +
        new URLSearchParams({ shopId: record.shopId }), { token, label: platforms[record.platform] + '订单服务' });
    },
    async suggest(record) {
      if (!difyReady) {
        if (demo) return { text: demoSuggestion(record), source: 'demo' };
        throw new HttpError(409, '请配置 Dify 工作流地址和 API 密钥。');
      }
      const recent = record.messages.slice(-10);
      const customerText = recent.findLast(message => message.author === 'customer')?.text;
      if (!customerText) throw new HttpError(409, '当前会话还没有客户消息。');
      const order = record.order;
      const result = await request(difyUrl + '/workflows/run', {
        method: 'POST', token: env.DIFY_API_KEY, label: 'Dify 工作流', timeout: 45_000,
        body: {
          inputs: {
            question: customerText.slice(0, 800),
            context: JSON.stringify({
              platform: platforms[record.platform],
              history: recent.slice(-5).map(({ author, text }) => ({ author, text: text.slice(0, 350) })),
              order: order && {
                status: order.status, product: order.product, carrier: order.carrier, progress: order.progress,
              },
            }),
          },
          response_mode: 'blocking',
          user: createHash('sha256').update(record.id).digest('hex'),
        },
      });
      const output = result?.data?.outputs?.reply;
      if (result?.data?.status !== 'succeeded' || typeof output !== 'string' || !output.trim()) {
        throw new HttpError(502, 'Dify 工作流未返回有效的 reply 输出。');
      }
      return { text: output.trim().slice(0, 2000), source: 'dify' };
    },
  };
}
