const bytes = text => Uint8Array.from(text, character => character.charCodeAt(0));

class Reader {
  constructor(buffer) {
    this.bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
    this.pos = 0;
  }
  take(n) {
    if (n < 0 || this.pos + n > this.bytes.length) throw new Error('PSD 数据不完整');
    const value = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return value;
  }
  u8() { return this.take(1)[0]; }
  u16() { return this.view.getUint16((this.pos += 2) - 2); }
  i16() { return this.view.getInt16((this.pos += 2) - 2); }
  u32() { return this.view.getUint32((this.pos += 4) - 4); }
  i32() { return this.view.getInt32((this.pos += 4) - 4); }
  ascii(n) { return String.fromCharCode(...this.take(n)); }
  block(n) { return new Reader(this.take(n)); }
}

class Writer {
  constructor() { this.chunks = []; this.length = 0; }
  push(chunk) { this.chunks.push(chunk); this.length += chunk instanceof Writer ? chunk.length : chunk.byteLength; }
  int(n, size) {
    const data = new Uint8Array(size);
    const view = new DataView(data.buffer);
    if (size === 1) view.setUint8(0, n);
    if (size === 2) view.setUint16(0, n);
    if (size === 4) view.setUint32(0, n);
    this.push(data);
  }
  text(value) { this.push(bytes(value)); }
  pad(n) { this.push(new Uint8Array((n - this.length % n) % n)); }
  section(other) { this.int(other.length, 4); this.push(other); }
  parts() { return this.chunks.flatMap(chunk => chunk instanceof Writer ? chunk.parts() : [chunk]); }
}

const maxPixels = 16_000_000;

function packBits(input, count) {
  const row = new Uint8Array(count);
  let i = 0, position = 0;
  while (i < input.length && position < count) {
    const control = input[i++];
    if (control < 128) {
      const length = control + 1;
      row.set(input.subarray(i, i + Math.min(length, count - position)), position);
      position += length;
      i += length;
    } else if (control !== 128) {
      const length = 257 - control;
      row.fill(input[i++], position, Math.min(position + length, count));
      position += length;
    }
  }
  if (position !== count) throw new Error('PSD 的 RLE 通道损坏');
  return row;
}

async function readPlanes(r, w, h, count) {
  const size = w * h;
  if (size * count > 64_000_000) throw new Error('PSD 通道超过本地工作台的处理上限');
  const compression = r.u16();
  if (compression === 0) return Array.from({ length: count }, () => r.take(size));
  if (compression === 1) {
    const rowSizes = Array.from({ length: h * count }, () => r.u16());
    return Array.from({ length: count }, (_, channel) => {
      const plane = new Uint8Array(size);
      for (let y = 0; y < h; y++) plane.set(packBits(r.take(rowSizes[channel * h + y]), w), y * w);
      return plane;
    });
  }
  if (compression === 2 || compression === 3) {
    const stream = new Blob([r.take(r.bytes.length - r.pos)]).stream().pipeThrough(new DecompressionStream('deflate'));
    const reader = stream.getReader();
    const data = new Uint8Array(size * count);
    let offset = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (offset + value.length > data.length) throw new Error('PSD 的 ZIP 通道长度异常');
        data.set(value, offset);
        offset += value.length;
      }
      if (offset !== data.length) throw new Error('PSD 的 ZIP 通道长度异常');
    } finally {
      await reader.cancel();
    }
    const planes = Array.from({ length: count }, (_, channel) => data.subarray(channel * size, (channel + 1) * size));
    if (compression === 3) for (const plane of planes) {
      for (let y = 0; y < h; y++) for (let x = 1; x < w; x++) {
        const p = y * w + x;
        plane[p] += plane[p - 1];
      }
    }
    return planes;
  }
  throw new Error('无法识别 PSD 的压缩方式');
}

function pixels(planes, width, height, mode) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const first = planes.get(0)?.[i] ?? 0;
    data[i * 4] = first;
    data[i * 4 + 1] = mode === 1 ? first : planes.get(1)?.[i] ?? 0;
    data[i * 4 + 2] = mode === 1 ? first : planes.get(2)?.[i] ?? 0;
    data[i * 4 + 3] = planes.get(-1)?.[i] ?? 255;
  }
  return { data, width, height };
}

function nameAndKind(extra) {
  extra.take(extra.u32());
  extra.take(extra.u32());
  const start = extra.pos;
  let name = new TextDecoder().decode(extra.take(extra.u8()));
  extra.take((4 - (extra.pos - start) % 4) % 4);
  let kind = 0;
  while (extra.pos + 12 <= extra.bytes.length) {
    const signature = extra.ascii(4);
    const tag = extra.ascii(4);
    const length = extra.u32();
    if ((signature !== '8BIM' && signature !== '8B64') || extra.pos + length > extra.bytes.length) break;
    const data = extra.block(length);
    if (length % 2 && extra.pos < extra.bytes.length) extra.take(1);
    if (tag === 'luni' && length >= 4) {
      const size = Math.min(data.u32() * 2, length - 4);
      name = new TextDecoder('utf-16be').decode(data.take(size)).replace(/\0+$/, '');
    }
    if ((tag === 'lsct' || tag === 'lsdk') && length >= 4) kind = data.u32();
  }
  return { name: name || '图层', kind };
}

export async function readPsd(buffer) {
  const reader = new Reader(buffer);
  if (reader.ascii(4) !== '8BPS' || reader.u16() !== 1) throw new Error('请选择标准 PSD 文件');
  reader.take(6);
  const channels = reader.u16();
  const height = reader.u32(), width = reader.u32();
  const depth = reader.u16(), mode = reader.u16();
  if (depth !== 8 || ![1, 3].includes(mode)) throw new Error('请先在 Photoshop 中转为每通道 8 位 RGB 或灰度');
  if (!width || !height || width * height > maxPixels || channels < 1 || channels > 56) throw new Error('PSD 画布尺寸超出处理范围');
  reader.take(reader.u32());
  reader.take(reader.u32());
  const section = reader.block(reader.u32());
  const info = section.bytes.length > 4 ? section.block(section.u32()) : null;
  const layers = [];
  let mergedAlpha = false;
  if (info && info.bytes.length >= 2) {
    const count = info.i16();
    if (Math.abs(count) > 256) throw new Error('PSD 图层数量超过 256');
    mergedAlpha = count < 0;
    const records = Array.from({ length: Math.abs(count) }, () => {
      const y = info.i32(), x = info.i32(), bottom = info.i32(), right = info.i32();
      const channels = Array.from({ length: info.u16() }, () => ({ id: info.i16(), length: info.u32() }));
      if (info.ascii(4) !== '8BIM') throw new Error('PSD 图层记录格式不支持');
      const blend = info.ascii(4);
      const opacity = info.u8() / 255;
      info.u8();
      const visible = !(info.u8() & 2);
      info.u8();
      return { x, y, w: right - x, h: bottom - y, channels, opacity, visible, blend, ...nameAndKind(info.block(info.u32())) };
    });
    let total = 0;
    for (const record of records) {
      const { x, y, w, h, name, visible, opacity } = record;
      const planes = new Map();
      total += Math.max(0, w) * Math.max(0, h);
      if (total > 32_000_000) throw new Error('PSD 图层总像素超过本地处理上限');
      for (const { id, length } of record.channels) {
        const data = info.block(length);
        if (record.kind || w <= 0 || h <= 0 || length < 2 || ![-1,0,1,2].includes(id)) continue;
        planes.set(id, (await readPlanes(data, w, h, 1))[0]);
      }
      if (planes.has(0)) layers.push({ x, y, name, visible, opacity, ...pixels(planes, w, h, mode) });
    }
  }
  if (!layers.length) {
    const colorChannels = mode === 1 ? 1 : 3;
    const planes = await readPlanes(reader, width, height, channels);
    const keyed = new Map(planes.slice(0, colorChannels).map((plane, i) => [i, plane]));
    if (channels > colorChannels && mergedAlpha) keyed.set(-1, planes[colorChannels]);
    layers.push({ x: 0, y: 0, name: '合成图', visible: true, opacity: 1, ...pixels(keyed, width, height, mode) });
  }
  return { width, height, layers: layers.reverse() };
}

function plane(data, channel) {
  const result = new Uint8Array(data.length / 4);
  for (let i = 0; i < result.length; i++) result[i] = data[i * 4 + channel];
  return result;
}

export function writePsd(width, height, inputLayers, composite) {
  if (width * height > maxPixels || inputLayers.length > 256) throw new Error('图稿尺寸或图层数量超过 PSD 导出上限');
  const file = new Writer();
  file.text('8BPS');
  file.int(1, 2);
  file.push(new Uint8Array(6));
  file.int(4, 2);
  file.int(height, 4);
  file.int(width, 4);
  file.int(8, 2);
  file.int(3, 2);
  file.int(0, 4);
  file.int(0, 4);
  const files = new Writer();
  const info = new Writer();
  info.int(-inputLayers.length, 2);
  const imageData = new Writer();
  for (const layer of [...inputLayers].reverse()) {
    info.int(layer.y, 4);
    info.int(layer.x, 4);
    info.int(layer.y + layer.height, 4);
    info.int(layer.x + layer.width, 4);
    info.int(4, 2);
    for (const [id, index] of [[0,0], [1,1], [2,2], [-1,3]]) {
      info.int(id, 2);
      info.int(layer.width * layer.height + 2, 4);
      imageData.int(0, 2);
      imageData.push(plane(layer.data, index));
    }
    info.text('8BIMnorm');
    info.int(Math.round((layer.opacity ?? 1) * 255), 1);
    info.int(0, 1);
    info.int(layer.visible === false ? 2 : 0, 1);
    info.int(0, 1);
    const extra = new Writer();
    extra.int(0, 4);
    extra.int(0, 4);
    const name = (layer.name || '图层').slice(0, 255);
    const fallback = name.replace(/[^\x20-\x7e]/g, '_');
    extra.int(fallback.length, 1);
    extra.text(fallback);
    extra.pad(4);
    extra.text('8BIMluni');
    extra.int(4 + (name.length + 1) * 2, 4);
    extra.int(name.length + 1, 4);
    for (let i = 0; i < name.length; i++) extra.int(name.charCodeAt(i), 2);
    extra.int(0, 2);
    info.section(extra);
  }
  info.push(imageData);
  info.pad(2);
  files.section(info);
  files.int(0, 4);
  file.section(files);
  file.int(0, 2);
  for (let i = 0; i < 4; i++) file.push(plane(composite, i));
  return new Blob(file.parts(), { type: 'image/vnd.adobe.photoshop' });
}
