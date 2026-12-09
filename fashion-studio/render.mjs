const rasterCanvases = new WeakMap();
const imageTextures = new WeakMap();

export function imageTexture(image, maxSize = 1024) {
  if (imageTextures.has(image)) return imageTextures.get(image);
  const scale = Math.min(1, maxSize / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const texture = context.getImageData(0, 0, canvas.width, canvas.height);
  imageTextures.set(image, texture);
  return texture;
}

function stampAsset(surface, primitive, maskColor) {
  const { pixels, depth, width, height, scaleX, scaleY } = surface;
  const { x, y, w, h, angle, asset, z } = primitive;
  if (w < .1 || h < .1) return;
  const texture = imageTexture(asset.image);
  const cosine = Math.cos(angle), sine = Math.sin(angle);
  const radiusX = .5 * (Math.abs(w * cosine) + Math.abs(h * sine));
  const radiusY = .5 * (Math.abs(w * sine) + Math.abs(h * cosine));
  const left = Math.max(0, Math.floor((x - radiusX) * scaleX));
  const right = Math.min(width - 1, Math.ceil((x + radiusX) * scaleX));
  const top = Math.max(0, Math.floor((y - radiusY) * scaleY));
  const bottom = Math.min(height - 1, Math.ceil((y + radiusY) * scaleY));
  for (let row = top; row <= bottom; row++) {
    const localY = (row + .5) / scaleY - y;
    for (let col = left; col <= right; col++) {
      const index = row * width + col;
      if (z < depth[index]) continue;
      const localX = (col + .5) / scaleX - x;
      const u = (localX * cosine + localY * sine) / w + .5;
      const v = (-localX * sine + localY * cosine) / h + .5;
      if (u < 0 || v < 0 || u >= 1 || v >= 1) continue;
      const source = ((v * texture.height | 0) * texture.width + (u * texture.width | 0)) * 4;
      const alpha = texture.data[source + 3] * asset.opacity / 255;
      if (alpha <= 0) continue;
      const p = index * 4, oldAlpha = pixels[p + 3] / 255 * (1 - alpha);
      const compositeAlpha = alpha + oldAlpha;
      for (let channel = 0; channel < 3; channel++) {
        const value = maskColor?.[channel] ?? texture.data[source + channel];
        pixels[p + channel] = maskColor ? value : (value * alpha + pixels[p + channel] * oldAlpha) / compositeAlpha;
      }
      pixels[p + 3] = compositeAlpha * 255;
      depth[index] = z;
    }
  }
}

function rasterTriangle(surface, points, colors, albedo, uv, grain, maskColor) {
  const { pixels, depth, width, height } = surface;
  const [a, b, c] = points;
  const edgeX = b[0] - a[0], edgeY = b[1] - a[1];
  const otherX = c[0] - a[0], otherY = c[1] - a[1];
  const area = edgeX * otherY - edgeY * otherX;
  if (Math.abs(area) < .0001) return;
  const left = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
  const right = Math.min(width - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
  const top = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
  const bottom = Math.min(height - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
  const dbX = otherY / area, dcX = -edgeY / area;
  const dbY = -otherX / area, dcY = edgeX / area;
  const depthB = b[2] - a[2], depthC = c[2] - a[2];
  const [colorA, colorB, colorC] = colors;
  const textureWidth = albedo?.width ?? 0, textureHeight = albedo?.height ?? 0;
  const texels = albedo?.data;
  const deltaU1 = uv ? uv[1][0] - uv[0][0] : 0, deltaU2 = uv ? uv[2][0] - uv[0][0] : 0;
  const deltaV1 = uv ? uv[1][1] - uv[0][1] : 0, deltaV2 = uv ? uv[2][1] - uv[0][1] : 0;
  for (let y = top; y <= bottom; y++) {
    const dy = y + .5 - a[1], dx = left + .5 - a[0];
    let weightB = dx * dbX + dy * dbY;
    let weightC = dx * dcX + dy * dcY;
    for (let x = left; x <= right; x++, weightB += dbX, weightC += dcX) {
      const weightA = 1 - weightB - weightC;
      if (weightA < -.00001 || weightB < -.00001 || weightC < -.00001) continue;
      const index = y * width + x;
      const z = a[2] + weightB * depthB + weightC * depthC;
      if (z < depth[index]) continue;
      depth[index] = z;
      const p = index * 4;
      if (maskColor) {
        pixels[p] = maskColor[0];
        pixels[p + 1] = maskColor[1];
        pixels[p + 2] = maskColor[2];
      } else {
        let texel = 0;
        if (texels) {
          const u = uv[0][0] + weightB * deltaU1 + weightC * deltaU2;
          const v = uv[0][1] + weightB * deltaV1 + weightC * deltaV2;
          texel = ((v * (textureHeight - 1) | 0) * textureWidth + (u * (textureWidth - 1) | 0)) * 4;
        }
        const fiber = grain ? (((Math.imul(x, 73856093) ^ Math.imul(y, 19349663)) >>> 11) % 11 - 5) * grain : 0;
        for (let ch = 0; ch < 3; ch++) {
          const value = colorA[ch] * weightA + colorB[ch] * weightB + colorC[ch] * weightC;
          pixels[p + ch] = (texels ? texels[texel + ch] * value / 255 : value) + fiber;
        }
      }
      pixels[p + 3] = 255;
    }
  }
}

export function renderGeometry(context, primitives, mask = null) {
  const { width, height } = context.canvas;
  const transform = context.getTransform();
  let raster = rasterCanvases.get(context.canvas);
  if (raster?.width !== width || raster?.height !== height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    raster = { canvas, width, height, paint: canvas.getContext('2d'), image: new ImageData(width, height), depth: new Float32Array(width * height) };
    rasterCanvases.set(context.canvas, raster);
  }
  raster.depth.fill(-Infinity);
  raster.image.data.fill(0);
  const surface = { ...raster, pixels: raster.image.data, scaleX: transform.a, scaleY: transform.d };
  const overlays = [];
  for (const part of primitives) {
    const maskColor = mask?.get(part.id);
    if (part.asset) {
      overlays.push(part);
      continue;
    }
    const points = part.points.map(([x, y, z]) => [x * surface.scaleX, y * surface.scaleY, z]);
    const { colors, albedo, uv, grain } = part;
    rasterTriangle(surface, points, colors, albedo, uv, grain, maskColor);
    if (points.length === 4) {
      rasterTriangle(surface, [points[0], points[2], points[3]], [colors[0], colors[2], colors[3]], albedo,
        uv ? [uv[0], uv[2], uv[3]] : null, grain, maskColor);
    }
  }
  for (const part of overlays) stampAsset(surface, part, mask?.get(part.id));
  raster.paint.putImageData(raster.image, 0, 0);
  context.save();
  context.resetTransform();
  context.drawImage(raster.canvas, 0, 0);
  context.restore();
}
