import net from 'node:net';
import tls from 'node:tls';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiError, check } from './bidding.mjs';

const frame = args => '*' + args.length + '\r\n' + args.map(s => '$' + Buffer.byteLength(s) + '\r\n' + s + '\r\n').join('');

// Small RESP2 client for AUTH, SELECT, SET NX and token-checked EVAL. Every
// command used here returns one simple reply, a null bulk string or an integer.
async function redis(url, args) {
  const u = new URL(url);
  if (!['redis:', 'rediss:'].includes(u.protocol)) throw new Error('Unexpected Redis scheme');
  const cmds = [];
  if (u.password) {
    cmds.push(['AUTH', ...(u.username ? [decodeURIComponent(u.username)] : []), decodeURIComponent(u.password)]);
  }
  if (u.pathname.length > 1) cmds.push(['SELECT', u.pathname.slice(1)]);
  cmds.push(args);
  return new Promise((resolve, reject) => {
    const host = u.hostname.replace(/^\[|\]$/g,'');
    const addr = {host, port: Number(u.port || 6379)};
    const secure = u.protocol === 'rediss:';
    const socket = secure ? tls.connect({...addr, servername: net.isIP(host) ? undefined : host}) : net.connect(addr);
    let response = '';
    const timer = setTimeout(() => socket.destroy(new Error('timeout')), 1200);
    socket.once(secure ? 'secureConnect' : 'connect', () => socket.write(cmds.map(frame).join('')));
    socket.on('data', b => {
      response += b.toString();
      const lines = response.split('\r\n').slice(0,-1);
      if (response.length > 8192 || lines.some(l => l[0] === '-')) socket.destroy(new Error('Redis request failed'));
      else if (lines.length === cmds.length) {
        resolve(lines.at(-1));
        socket.destroy();
      }
    });
    socket.on('error', reject);
    socket.on('close', () => { clearTimeout(timer); reject(new Error('Redis connection closed')); });
  });
}

export async function withLock({redisUrl, demo}, key, operation) {
  if (!redisUrl) {
    check(demo, '未配置 Redis，竞价写入已停止', 503, 'REDIS_REQUIRED');
    return operation();
  }
  const token = randomUUID();
  const busyUntil = Date.now() + 1100;
  for (;;) {
    let reply;
    try {
      reply = await redis(redisUrl, ['SET',key,token,'NX','PX','10000']);
    } catch {
      throw new ApiError('竞价锁服务暂不可用，请稍后重试',503,'REDIS_UNAVAILABLE');
    }
    if (reply === '+OK') break;
    check(reply === '$-1' && Date.now() < busyUntil,'当前出价较多，请刷新后重试',409,'LOCK_BUSY');
    await delay(18 + Math.random() * 22);
  }
  try {
    // All local operations are short synchronous SQLite transactions. SQLite
    // also serializes writes if a paused process outlives its Redis lease.
    return operation();
  } finally {
    const release = "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end";
    await redis(redisUrl, ['EVAL', release, '1', key, token]).catch(() => {
      // A committed bid must not look failed due to an unlock error.
      console.warn('Redis 解锁失败，等候租约过期');
    });
  }
}
