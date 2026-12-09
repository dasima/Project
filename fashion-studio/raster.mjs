import { renderGeometry } from './render.mjs';

export function canvasOf(width, height) {
  const node = document.createElement('canvas');
  node.width = width;
  node.height = height;
  return node;
}

export function fromPixels({ width, height, data }) {
  const canvas = canvasOf(width, height);
  canvas.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
  return canvas;
}

export async function loadImage(source) {
  const url = typeof source === 'string' ? source : URL.createObjectURL(source);
  const image = new Image();
  try {
    image.src = url;
    await image.decode();
    const { width, height } = image;
    if (width * height > 16_000_000) throw new Error('图像超过 1600 万像素，请缩小后导入');
    const canvas = canvasOf(width, height);
    canvas.getContext('2d').drawImage(image, 0, 0);
    return canvas;
  } finally {
    if (typeof source !== 'string') URL.revokeObjectURL(url);
  }
}

export function cropPixels(data, width, height) {
  let left = width, right = -1, top = height, bottom = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!data[(y * width + x) * 4 + 3]) continue;
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  if (right < left) return null;
  const w = right - left + 1, h = bottom - top + 1;
  const cropped = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const start = ((top + y) * width + left) * 4;
    cropped.set(data.subarray(start, start + w * 4), y * w * 4);
  }
  return { data: cropped, x: left, y: top, width: w, height: h };
}

export function removeBackground(image, tolerance) {
  const { width: w, height: h } = image;
  const original = image.getContext('2d').getImageData(0, 0, w, h);
  const { data } = original;
  const max = tolerance * tolerance * 3;
  const border = new Map();
  function sample(x, y) {
    const p = 4 * (y * w + x);
    if (data[p + 3] < 30) return;
    const color = Array.from(data.subarray(p, p + 3));
    const key = color.map(c => c >> 4).join();
    const previous = border.get(key);
    if (previous) previous.count++;
    else border.set(key, { color, count: 1 });
  }
  for (let i = 0; i < 40; i++) {
    const x = Math.floor(i * (w - 1) / 39), y = Math.floor(i * (h - 1) / 39);
    sample(x, 0); sample(x, h - 1); sample(0, y); sample(w - 1, y);
  }
  const colors = [...border.values()].sort((a, b) => b.count - a.count).slice(0, 2).filter((entry, i, ranked) => i === 0 || entry.count >= ranked[0].count * .35);
  if (!colors.length) return original;
  const visited = new Uint8Array(w * h), queue = new Uint32Array(w * h);
  let end = 0;
  function enqueue(i) {
    if (visited[i]) return;
    visited[i] = 1;
    const p = i * 4;
    if (data[p + 3] && !colors.some(({ color: [r,g,b] }) => (r-data[p])**2 + (g-data[p+1])**2 + (b-data[p+2])**2 <= max)) return;
    queue[end++] = i;
  }
  for (let x = 0; x < w; x++) { enqueue(x); enqueue((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { enqueue(y * w); enqueue(y * w + w - 1); }
  for (let start = 0; start < end; start++) {
    const p = queue[start], x = p % w;
    data[p * 4 + 3] = 0;
    if (x) enqueue(p - 1);
    if (x + 1 < w) enqueue(p + 1);
    if (p >= w) enqueue(p - w);
    if (p + w < w * h) enqueue(p + w);
  }
  return original;
}

export function polygonMask(width, height, points) {
  const canvas = canvasOf(width, height);
  const ctx = canvas.getContext('2d');
  ctx.beginPath();
  ctx.moveTo(...points[0]);
  for (const point of points.slice(1)) ctx.lineTo(...point);
  ctx.closePath();
  ctx.fill();
  return canvas;
}

export function whitenPhoto(image, keepLight) {
  const { width, height } = image;
  const canvas = canvasOf(width, height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  const pixels = ctx.getImageData(0, 0, width, height);
  const blurred = canvasOf(width, height);
  const blurredCtx = blurred.getContext('2d');
  blurredCtx.filter = 'blur(' + Math.max(3, Math.round(Math.min(width, height) / 31)) + 'px)';
  blurredCtx.drawImage(image, 0, 0);
  const light = blurredCtx.getImageData(0, 0, width, height).data;
  const luminance = (r, g, b) => .2126 * r + .7152 * g + .0722 * b;
  for (let i = 0; i < pixels.data.length; i += 4) {
    if (!pixels.data[i + 3]) continue;
    const value = keepLight ? Math.round(217 + luminance(light[i], light[i+1], light[i+2]) * .15) : 255;
    pixels.data[i] = pixels.data[i+1] = pixels.data[i+2] = value;
  }
  ctx.putImageData(pixels, 0, 0);
  return canvas;
}

export function fillFromEdges(image, mask) {
  const { width, height } = image;
  const canvas = canvasOf(width, height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, width, height);
  const stencil = mask.getContext('2d').getImageData(0, 0, width, height).data;
  const original = pixels.data.slice();
  const sample = (i, step, remaining) => {
    for (let distance = 1; distance <= remaining; distance++) {
      const p = (i + distance * step) * 4;
      if (stencil[p + 3] < 15 && original[p + 3] > 20) return p;
    }
    return null;
  };

  let filled = 0;
  for (let row = 0; row < height; row++) {
    let start = 0;
    while (start < width) {
      while (start < width && stencil[(row * width + start) * 4 + 3] === 0) start++;
      if (start === width) break;
      let end = start + 1;
      while (end < width && stencil[(row * width + end) * 4 + 3] > 0) end++;
      const first = row * width + start, last = row * width + end - 1;
      const left = sample(first, -1, Math.min(start, 48));
      const right = sample(last, 1, Math.min(width - end, 48));
      if (left !== null || right !== null) {
        for (let x = start; x < end; x++) {
          const p = (row * width + x) * 4;
          const fraction = (x - start + 1) / (end - start + 1);
          const opacity = stencil[p + 3] / 255;
          for (let c = 0; c < 4; c++) {
            const a = original[(left ?? right) + c], b = original[(right ?? left) + c];
            pixels.data[p + c] = (a + (b - a) * fraction) * opacity + original[p + c] * (1 - opacity);
          }
          filled++;
        }
      }
      start = end;
    }
  }
  if (!filled) throw new Error('圈选外没有可用于补画的相邻像素');
  context.putImageData(pixels, 0, 0);
  return canvas;
}

export function isolateScene(scene, composite, layerNames) {
  const { width, height, data } = composite;
  const ids = [...new Set(scene.primitives.map(p => p.id))];
  const slotById = new Map(ids.map((id, index) => [id, index]));
  const colors = ids.map((_, i) => {
    const key = i + 1;
    return [(key & 7) * 32 + 12, ((key >> 3) & 7) * 32 + 12, ((key >> 6) & 7) * 32 + 12];
  });
  const mask = canvasOf(width, height);
  const ctx = mask.getContext('2d', { willReadFrequently: true });
  renderGeometry(ctx, scene.primitives, new Map(ids.map(id => [id, colors[slotById.get(id)]])));
  const maskData = ctx.getImageData(0, 0, width, height).data;
  const pixelOwners = new Int16Array(width * height).fill(-1);
  const bounds = ids.map(() => [width, height, -1, -1]);
  const cached = new Map();
  for (let i = 0; i < pixelOwners.length; i++) {
    const p = i * 4;
    if (!data[p + 3]) continue;
    const [r, g, b] = maskData.subarray(p, p + 3);
    const key = r | (g << 8) | (b << 16);
    if (!cached.has(key)) {
      let closest = -1, distance = Infinity;
      colors.forEach(([cr,cg,cb], index) => {
        const delta = (cr-r) ** 2 + (cg-g) ** 2 + (cb-b) ** 2;
        if (delta < distance) {
          closest = index;
          distance = delta;
        }
      });
      cached.set(key, closest);
    }
    const index = cached.get(key);
    if (index < 0) continue;
    pixelOwners[i] = index;
    const rect = bounds[index], x = i % width, y = Math.floor(i / width);
    rect[0] = Math.min(rect[0], x); rect[1] = Math.min(rect[1], y);
    rect[2] = Math.max(rect[2], x); rect[3] = Math.max(rect[3], y);
  }
  const result = ids.map((id, index) => {
    const [x,y,right,bottom] = bounds[index];
    if (right < x) return null;
    const w = right - x + 1, h = bottom - y + 1;
    return { x, y, width: w, height: h, data: new Uint8ClampedArray(w * h * 4), name: layerNames.get(id) ?? '坐凳' };
  });
  for (let i = 0; i < pixelOwners.length; i++) {
    if (pixelOwners[i] < 0) continue;
    const layer = result[pixelOwners[i]];
    const p = ((Math.floor(i / width) - layer.y) * layer.width + i % width - layer.x) * 4;
    layer.data.set(data.subarray(i * 4, i * 4 + 4), p);
  }
  return result.filter(Boolean);
}

export function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
