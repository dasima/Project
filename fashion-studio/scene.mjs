import { renderGeometry } from './render.mjs';

export const poses = {
  stand: { name: '站立', icon: 'person', hip: [0, .99, 0], chest: [0, 1.36, 0], knees: [[-.108, .54, .02], [.125, .54, -.025]], ankles: [[-.12, .107, .04], [.148, .107, -.04]], elbows: [[-.27, 1.19, .045], [.29, 1.16, .006]], hands: [[-.285, 1.095, .255], [.313, .94, .012]] },
  sit: { name: '坐姿', icon: 'sit', hip: [0, .63, -.16], chest: [.017, 1.015, -.08], knees: [[-.145, .56, .29], [.158, .56, .282]], ankles: [[-.15, .108, .34], [.178, .108, .31]], elbows: [[-.27, .84, .035], [.283, .825, .007]], hands: [[-.235, .76, .25], [.23, .68, .24]] },
  raise: { name: '抬手', icon: 'raise', hip: [.018, .99, 0], chest: [0, 1.36, 0], knees: [[-.108, .54, .02], [.134, .54, -.025]], ankles: [[-.13, .107, .04], [.162, .107, -.04]], elbows: [[-.377, 1.41, .09], [.288, 1.16, .01]], hands: [[-.414, 1.64, .19], [.309, .95, .015]] },
  drink: { name: '喝咖啡', icon: 'cup', hip: [.008, .99, 0], chest: [-.014, 1.36, 0], knees: [[-.108, .54, .02], [.125, .54, -.025]], ankles: [[-.12, .107, .04], [.148, .107, -.04]], elbows: [[-.307, 1.224, .115], [.286, 1.16, .01]], hands: [[-.095, 1.52, .235], [.31, .95, .01]] },
  turn: { name: '转身', icon: 'rotate', hip: [.012, .99, 0], chest: [0, 1.36, 0], knees: [[-.108, .54, .02], [.125, .54, -.025]], ankles: [[-.12, .107, .04], [.148, .107, -.04]], elbows: [[-.27, 1.19, .045], [.29, 1.16, .006]], hands: [[-.285, 1.095, .255], [.313, .94, .012]], rotation: Math.PI },
};

export const garmentStyles = { polo: '短袖 Polo 衫', shirt: '长袖衬衫', tee: '圆领短袖', none: '移除上衣' };
export const props = { cup: '咖啡杯', umbrella: '雨伞', necklace: '项链', shoe: '鞋子', none: '空手' };
export const materials = { cotton: '棉布', linen: '亚麻', denim: '斜纹牛仔', satin: '缎面' };
export const figures = { standard: '标准版型', tall: '高挑版型', broad: '宽肩版型' };
export const anchors = { torso: '上身', front: '上衣前片', back: '上衣后片', rightSleeve: '右袖', leftSleeve: '左袖', rightCuff: '右袖口', leftCuff: '左袖口', collar: '领子', rightHand: '右手', leftHand: '左手', head: '头部', rightLeg: '右裤腿', leftLeg: '左裤腿', rightFoot: '右脚', leftFoot: '左脚' };
export const sceneLayers = [
  ['hair', '头发', '人物', '#33312c'], ['hat', '帽子', '人物', '#a86e49'], ['base', '模特底层', '人物', '#ba8f74'],
  ['collar', '领子', '上衣裁片', '#c9ae81'], ['front', '前片', '上衣裁片', '#d4bd97'], ['back', '后片', '上衣裁片', '#cfb58c'],
  ['leftSleeve', '左袖', '上衣裁片', '#c9ae81'], ['rightSleeve', '右袖', '上衣裁片', '#c9ae81'],
  ['waist', '腰头', '裤子裁片', '#65796b'], ['leftLeg', '左裤腿', '裤子裁片', '#788c7d'], ['rightLeg', '右裤腿', '裤子裁片', '#788c7d'],
  ['cord', '抽绳', '裤子裁片', '#d2c4a5'], ['metal', '抽绳金属头', '裤子裁片', '#b68e56'],
  ['necklace', '项链', '配饰', '#c9a260'], ['leftShoe', '左鞋', '配饰', '#e9e4d2'], ['rightShoe', '右鞋', '配饰', '#e9e4d2'],
  ['held', '咖啡杯', '配饰', '#587569'], ['handFront', '握持手指', '配饰', '#b78b70'],
].map(([id, name, group, color]) => ({ id, name, group, color }));

export const defaults = {
  pose: 'stand', garment: 'polo', held: 'cup', cord: '#d2c4a5', metal: '#b68e56', top: '#d4bd97',
  pants: '#738575', skin: '#cda18a', material: 'cotton', pattern: 'plain', hidePants: false, texture: null, raiseAmount: 0, figure: 'standard',
  mesh: null, meshScale: .22, meshYaw: 0, meshColor: '#527365',
};

const add = (a, b) => a.map((v, i) => v + b[i]);
const sub = (a, b) => a.map((v, i) => v - b[i]);
const mul = (a, n) => a.map(v => v * n);
const dot = (a, b) => a.reduce((v, x, i) => v + x * b[i], 0);
const cross = (a, b) => [a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]];
const unit = a => mul(a, 1 / (Math.hypot(...a) || 1));
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const palette = new Map();
function rgb(hex) {
  if (!palette.has(hex)) palette.set(hex, [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)));
  return palette.get(hex);
}
const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
const softbox = unit([-.57, .63, .62]);
const bounce = unit([.75, .28, .59]);
const rim = unit([.27, .65, -.7]);
let scannedHead = null;
let lastGeometry = null;

function sampleHair(point) {
  const [x, y, z] = point;
  const t = clamp((z + .046) / .1, 0, 1);
  const front = .061 + .012 * Math.sin(18 * x + .4) + .006 * Math.cos(40 * x);
  const line = -.008 + (front + .008) * t * t * (3 - 2 * t);
  const ear = .063 * clamp((Math.abs(x) - .064) / .016, 0, 1);
  return y - line - ear;
}

function eyeSurface() {
  const width = 96, height = 40, data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const u = x / (width - 1), v = y / (height - 1);
    const radius = Math.hypot((u - .52) / .16, (v - .46) / .66);
    let color;
    if (v < .07 || v > .94) color = [111, 83, 72];
    else if (Math.hypot((u - .48) / .025, (v - .34) / .098) < 1) color = [219, 211, 194];
    else if (radius < .4) color = [29, 25, 22];
    else if (radius < 1) {
      const ray = Math.sin(Math.atan2(v - .46, u - .52) * 17) * 7;
      const value = radius < .86 ? 1 : .61;
      color = [87 + ray, 66 + ray, 49 + ray].map(channel => channel * value);
    } else {
      const shade = .82 + .17 * Math.sin(v * Math.PI) - .14 * Math.abs(u - .5) * 2;
      color = [207 * shade, 192 * shade, 177 * shade];
    }
    data.set([...color, 255], (y * width + x) * 4);
  }
  return { width, height, data };
}

function buildEye(positions, triangles, side) {
  const center = side < 0 ? -.033 : .029;
  const span = .031;
  const candidates = triangles.map(triangle => triangle.map(index => positions[index])).filter(points =>
    points.some(([x, y, z]) => Math.abs(x - center) < .022 && Math.abs(y - .021) < .013 && z > 0));
  function surfaceAt(x, y) {
    let depth = -Infinity;
    for (const [a, b, c] of candidates) {
      const dx = b[0] - a[0], dy = b[1] - a[1], ex = c[0] - a[0], ey = c[1] - a[1];
      const determinant = dx * ey - dy * ex;
      if (Math.abs(determinant) < 1e-9) continue;
      const beta = ((x - a[0]) * ey - (y - a[1]) * ex) / determinant;
      const gamma = ((y - a[1]) * dx - (x - a[0]) * dy) / determinant;
      if (beta >= 0 && gamma >= 0 && beta + gamma <= 1) {
        depth = Math.max(depth, a[2] + beta * (b[2] - a[2]) + gamma * (c[2] - a[2]));
      }
    }
    return depth;
  }
  const columns = 24, rows = 9;
  const grid = Array.from({ length: rows + 1 }, (_, row) => Array.from({ length: columns + 1 }, (_, column) => {
    const u = column / columns, v = row / rows;
    const x = center + (u - .5) * span;
    const arch = Math.sin(u * Math.PI) ** .68;
    const y = .0208 + side * .003 * (u - .5) + (.0046 - .008 * v) * arch;
    const depth = surfaceAt(x, y);
    return { position: [x, y, depth + .0014], uv: [u, v] };
  }));
  const faces = [];
  for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
    const face = [grid[row][column], grid[row][column + 1], grid[row + 1][column + 1], grid[row + 1][column]];
    if (face.every(vertex => Number.isFinite(vertex.position[2]))) faces.push(face);
  }
  return faces;
}

export function setHeadModel(buffer, albedo) {
  const header = new DataView(buffer);
  if (header.getUint32(0, true) !== 0x46546c67 || header.getUint32(4, true) !== 2) throw new Error('扫描头像文件格式无效');
  const jsonLength = header.getUint32(12, true);
  const schema = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLength)));
  const binaryOffset = 28 + jsonLength;
  function values(accessorId, channels, format) {
    const accessor = schema.accessors[accessorId];
    const view = schema.bufferViews[accessor.bufferView];
    return new format(buffer, binaryOffset + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0), accessor.count * channels);
  }
  const primitive = schema.meshes[0].primitives[0];
  const rawPositions = values(primitive.attributes.POSITION, 3, Float32Array);
  const rawNormals = values(primitive.attributes.NORMAL, 3, Float32Array);
  const rawUV = values(primitive.attributes.TEXCOORD_0, 2, Float32Array);
  const indices = values(primitive.indices, 1, Uint16Array);
  const positions = [], normals = [], coordinates = [];
  for (let i = 0; i < rawPositions.length; i += 3) {
    const x = rawPositions[i] * .045;
    const y = (rawPositions[i + 1] - 1.26) * .046;
    const z = rawPositions[i + 2] * .045 - .021;
    const neck = clamp((-rawPositions[i + 1] - .9) / .93, 0, 1);
    positions.push([
      x + (clamp(x, -.051, .051) - x) * neck,
      y,
      z + (clamp(z, -.051, .047) - z) * neck,
    ]);
    normals.push(unit([rawNormals[i] / .045, rawNormals[i + 1] / .046, rawNormals[i + 2] / .045]));
    const j = coordinates.length * 2;
    coordinates.push([rawUV[j], 1 - rawUV[j + 1]]);
  }
  const triangles = [], hair = [];
  for (let i = 0; i < indices.length; i += 3) {
    const triangle = [indices[i], indices[i + 1], indices[i + 2]];
    if (triangle.some(index => rawPositions[index * 3 + 1] < -1.83)) continue;
    triangles.push(triangle);
    const clipped = [];
    for (let side = 0; side < 3; side++) {
      const from = triangle[side], to = triangle[(side + 1) % 3];
      const a = sampleHair(positions[from]), b = sampleHair(positions[to]);
      if (a >= 0) clipped.push([positions[from], normals[from]]);
      if ((a < 0) !== (b < 0)) {
        const fraction = a / (a - b);
        clipped.push([mix(positions[from], positions[to], fraction), unit(mix(normals[from], normals[to], fraction))]);
      }
    }
    for (let index = 1; index < clipped.length - 1; index++) hair.push([clipped[0], clipped[index], clipped[index + 1]]);
  }
  const eyes = [-1, 1].map(side => ({ side, faces: buildEye(positions, triangles, side) }));
  scannedHead = { positions, normals, coordinates, triangles, hair, eyes, albedo, iris: eyeSurface() };
}

export function readObj(text, name) {
  const vertices = [], triangles = [];
  for (const line of text.split(/\r?\n/)) {
    const [kind, ...values] = line.split('#', 1)[0].trim().split(/\s+/);
    if (kind === 'v') {
      const vertex = values.slice(0, 3).map(Number);
      if (vertex.length !== 3 || !vertex.every(v => Number.isFinite(v) && Math.abs(v) < 1e9)) throw new Error('OBJ 中存在无效顶点');
      vertices.push(vertex);
      if (vertices.length > 8000) throw new Error('请将 OBJ 简化到 8000 个顶点以内');
    }
    if (kind !== 'f' || values.length < 3) continue;
    const polygon = values.map(value => {
      const index = Number(value.split('/', 1)[0]);
      if (!Number.isInteger(index) || !index) throw new Error('OBJ 中存在无效面索引');
      return index > 0 ? index - 1 : vertices.length + index;
    });
    for (let i = 1; i < polygon.length - 1; i++) {
      triangles.push([polygon[0], polygon[i], polygon[i + 1]]);
      if (triangles.length > 14000) throw new Error('请将 OBJ 简化到 14000 个三角面以内');
    }
  }
  if (!triangles.length || triangles.some(triangle => triangle.some(i => i < 0 || i >= vertices.length))) throw new Error('OBJ 中没有可用的面');
  const positive = [0, 1, 2].map(i => Math.max(...vertices.map(p => p[i])));
  const negative = [0, 1, 2].map(i => Math.min(...vertices.map(p => p[i])));
  const size = Math.max(...sub(positive, negative));
  if (!size) throw new Error('OBJ 模型尺寸无效');
  const center = mix(positive, negative, .5);
  return { name, triangles, vertices: vertices.map(point => mul(sub(point, center), 1 / size)) };
}

export function isMesh(mesh) {
  return typeof mesh?.name === 'string' && Array.isArray(mesh.vertices) && mesh.vertices.length <= 8000 &&
    Array.isArray(mesh.triangles) && mesh.triangles.length > 0 && mesh.triangles.length <= 14000 &&
    mesh.vertices.every(p => Array.isArray(p) && p.length === 3 && p.every(v => Number.isFinite(v) && Math.abs(v) <= .501)) &&
    mesh.triangles.every(p => Array.isArray(p) && p.length === 3 && p.every(i => Number.isInteger(i) && i >= 0 && i < mesh.vertices.length));
}

export function poseState(pose) {
  const p = poses[pose] ?? poses.stand;
  return { ...p, rotation: p.rotation ?? 0, seated: pose === 'sit' ? 1 : 0 };
}

export function interpolatePose(a, b, t) {
  return {
    hip: mix(a.hip, b.hip, t), chest: mix(a.chest, b.chest, t),
    knees: a.knees.map((k, i) => mix(k, b.knees[i], t)), ankles: a.ankles.map((k, i) => mix(k, b.ankles[i], t)),
    elbows: a.elbows.map((k, i) => mix(k, b.elbows[i], t)), hands: a.hands.map((k, i) => mix(k, b.hands[i], t)),
    rotation: a.rotation + (b.rotation - a.rotation) * t, seated: a.seated + (b.seated - a.seated) * t,
  };
}

function roundRing(center, radiusX, radiusZ, count = 28, u = [1, 0, 0], v = [0, 0, 1]) {
  return Array.from({ length: count }, (_, i) => {
    const a = i * 2 * Math.PI / count;
    return add(center, add(mul(u, Math.sin(a) * radiusX), mul(v, Math.cos(a) * radiusZ)));
  });
}

function buildScene(settings, pose, solo) {
  const faces = [];
  const bindings = {};
  const { hip, chest, knees, ankles, elbows } = pose;
  const hands = pose.hands.map((p, i) => i ? p : add(p, [0, settings.raiseAmount * .14, 0]));
  const neck = add(chest, [0, .149, 0]);
  const head = add(neck, [0, .095, .005]);
  const skin = settings.skin;
  const noTop = settings.garment === 'none';
  const long = settings.garment === 'shirt';
  const fabric = { type: settings.material, pattern: settings.pattern, texture: settings.texture };
  const pantsFabric = { type: 'cotton' };

  function face(id, points, color, uv = null, material = null, normal = null) {
    faces.push({ id, points, color, uv, material, normal: normal ?? unit(cross(sub(points[1], points[0]), sub(points[2], points[0]))) });
  }

  function loft(id, rings, color, material = null) {
    const normals = rings.map((ring, j) => ring.map((_, i) => {
      const prev = (i + ring.length - 1) % ring.length, next = (i + 1) % ring.length;
      const along = sub(rings[Math.min(j + 1, rings.length - 1)][i], rings[Math.max(0, j - 1)][i]);
      let across = sub(ring[next], ring[prev]);
      if (Math.hypot(...across) < .00001) {
        const neighbor = rings[j === 0 ? 1 : j - 1];
        across = sub(neighbor[next], neighbor[prev]);
      }
      return unit(cross(across, along));
    }));
    for (let j = 0; j < rings.length - 1; j++) {
      const first = rings[j], last = rings[j + 1];
      for (let i = 0; i < first.length; i++) {
        const next = (i + 1) % first.length;
        const idAtFace = typeof id === 'function' ? id((i + .5) / first.length) : id;
        face(idAtFace, [first[i], first[next], last[next], last[i]], color, [(i + .5) / first.length, (j + .5) / (rings.length - 1)], material);
        faces.at(-1).normals = [normals[j][i], normals[j][next], normals[j + 1][next], normals[j + 1][i]];
      }
    }
  }

  function profile(id, center, bands, color, material = null, count = 28) {
    loft(id, bands.map(([y, rx, rz, z = 0, drape = 0], row) => {
      const base = add(center, [0, y, z]);
      return roundRing(base, rx, rz, count).map((point, i) => {
        const angle = i * Math.PI * 2 / count;
        const fold = drape * (Math.sin(5 * angle + row * .48) + .37 * Math.cos(9 * angle - row * .3));
        return [point[0] + fold * Math.sin(angle), point[1], point[2] + fold * Math.cos(angle)];
      });
    }), color, material);
  }

  function tube(id, points, widths, color, material = null, count = 20, folds = null) {
    const rings = points.map((p, index) => {
      const axis = unit(sub(points[Math.min(index + 1, points.length - 1)], points[Math.max(0, index - 1)]));
      const basis = Math.abs(axis[2]) > .92 ? [0, 1, 0] : [0, 0, 1];
      const u = unit(cross(axis, basis));
      const v = unit(cross(u, axis));
      const [x, z = x] = Array.isArray(widths[index]) ? widths[index] : [widths[index]];
      const ring = roundRing(p, x, z, count, u, v);
      if (!folds?.[index]) return ring;
      return ring.map((point, i) => {
        const angle = i * Math.PI * 2 / count;
        const ripple = folds[index] * (Math.sin(4 * angle + index * .76) + .36 * Math.sin(9 * angle - index * .5));
        return add(point, mul(unit(sub(point, p)), ripple));
      });
    });
    loft(id, rings, color, material);
  }

  function addScan() {
    const { positions, normals, coordinates, triangles, hair, eyes, albedo, iris } = scannedHead;
    const world = positions.map(point => add(head, point));
    const headSurface = { type: 'skin', albedo };
    const eyeMaterial = { albedo: iris };
    const hairSurface = { type: 'hair' };
    for (const indexes of triangles) {
      const smooth = indexes.map(i => normals[i]);
      face('base', indexes.map(i => world[i]), skin, null, headSurface, unit(smooth.reduce(add)));
      Object.assign(faces.at(-1), { normals: smooth, coordinates: indexes.map(i => coordinates[i]) });
    }
    for (const { side, faces: eyeFaces } of eyes) {
      for (const eye of eyeFaces) {
        face('base', eye.map(({ position }) => add(head, position)), defaults.skin, null, eyeMaterial, unit([side * .19, -.12, .98]));
        faces.at(-1).coordinates = eye.map(({ uv }) => uv);
      }
    }
    const hairPoints = new WeakMap();
    for (const triangle of hair) {
      const smooth = triangle.map(([, normal]) => normal);
      const [point] = triangle[0];
      const shape = triangle.map(([position, normal]) => {
        if (hairPoints.has(position)) return hairPoints.get(position);
        const height = .0011 + .0055 * clamp(sampleHair(position) / .04, 0, 1);
        const outer = add(add(head, position), mul(normal, height));
        hairPoints.set(position, outer);
        return outer;
      });
      face('hair', shape, '#332923', [point[0] * 11, point[2] * 14], hairSurface, unit(smooth.reduce(add)));
      faces.at(-1).normals = smooth;
    }
  }

  function sphere(id, center, size, color, detail = 22) {
    const bands = Array.from({ length: 13 }, (_, i) => {
      const a = -Math.PI / 2 + i * Math.PI / 12;
      return [Math.sin(a) * size[1], Math.cos(a) * size[0], Math.cos(a) * size[2]];
    });
    profile(id, center, bands, color, null, detail);
  }

  function lines(id, points, color, radius = .0017) {
    tube(id, points, points.map(() => radius), color, null, 6);
  }

  function shoe(id, point, side) {
    const at = add(point, [0, -.055, .043]);
    profile(id, at, [[-.021, 0, 0], [-.021, .062, .108], [-.015, .065, .118], [.004, .065, .12], [.01, .062, .115]], '#e8e3d3');
    profile(id, at, [[.007, .061, .11], [.031, .061, .10, .008], [.049, .054, .075, -.01], [.074, .044, .052, -.037], [.078, 0, 0, -.037]], '#cdd0c5');
    for (let i = 0; i < 4; i++) {
      const y = .054 + i * .0055, z = .046 - i * .017;
      lines(id, [[-.027, y, z], [0, y + .006, z + .005], [.026, y, z]].map(p => add(at, p)), '#f4f0df', .0021);
    }
    lines(id, [[side * .056, .019, .067], [side * .059, .026, .025], [side * .055, .03, -.025]].map(p => add(at, p)), '#778c7c');
  }

  function object(kind, origin, id) {
    if (kind === 'custom' && settings.mesh) {
      const scale = solo ? .29 : settings.meshScale;
      const angle = settings.meshYaw * Math.PI / 180;
      const cos = Math.cos(angle), sin = Math.sin(angle);
      const points = settings.mesh.vertices.map(([x,y,z]) => add(origin, mul([x * cos + z * sin, y, z * cos - x * sin], scale)));
      for (const indices of settings.mesh.triangles) face(id, indices.map(index => points[index]), settings.meshColor);
    }
    if (kind === 'cup') {
      profile(id, origin, [[-.068, 0, 0], [-.068, .032, .032], [-.061, .037, .037], [-.028, .04, .04], [.029, .045, .045], [.045, .046, .046]], '#496d5d');
      profile(id, origin, [[-.018, .0415, .0415], [-.013, .0435, .0435], [.018, .0455, .0455], [.023, .045, .045]], '#c2a37d');
      profile(id, origin, [[.043, .047, .047], [.048, .052, .052], [.055, .051, .051], [.058, .043, .043], [.065, .036, .036], [.065, 0, 0]], '#f1edda');
    }
    if (kind === 'umbrella') {
      lines(id, [[-.025, -.125, 0], [-.047, -.147, 0], [-.066, -.131, 0], [-.063, -.095, 0], [-.009, -.042, 0], [0, .11, 0]].map(p => add(origin, p)), '#af8758', .007);
      lines(id, [add(origin, [0, -.045, 0]), add(origin, [0, .46, 0])], '#b7ada2', .0055);
      const center = add(origin, [0, .29, 0]);
      const ribs = 32;
      loft(id, [[.018, .26], [.075, .205], [.122, .116], [.145, .038], [.15, 0]].map(([height, r]) => roundRing(add(center, [0, height, 0]), r, r, ribs)), '#496653', { type: 'nylon', pattern: 'panels' });
      for (let a = 0; a < 8; a++) {
        const angle = a * Math.PI / 4;
        lines(id, [[.018, .26], [.075, .205], [.122, .116], [.149, .001]].map(([y, r]) => add(center, [Math.sin(angle)*r, y+.001, Math.cos(angle)*r])), '#354b3c');
      }
    }
    if (kind === 'necklace') {
      const points = Array.from({ length: 37 }, (_, i) => {
        const a = 2 * Math.PI * i / 36;
        return add(origin, [.078 * Math.sin(a), -.025 - .048 * Math.max(0, Math.cos(a)), .097 * Math.cos(a)]);
      });
      lines(id, points, '#bb9654', .0032);
      sphere(id, add(origin, [0, -.084, .1]), [.013, .016, .004], '#d9ad61', 12);
    }
    if (kind === 'shoe') shoe(id, add(origin, [0, .05, 0]), 1);
  }

  if (solo) {
    object(solo, [0, .93, 0], 'held');
    return { faces, bindings };
  }

  const torso = add(chest, [0, -.075, .004]);
  const waistInfluence = y => clamp((-y - .085) / .23, 0, 1) ** 1.4;
  const bodyBands = [[-.36, .141, .078], [-.244, .129, .076], [-.17, .135, .078], [-.105, .145, .083], [-.035, .172, .097], [.047, .183, .098], [.094, .148, .074], [.134, .058, .05], [.146, .041, .04]]
    .map(([y, width, depth]) => [y, width, depth, (hip[2] - chest[2]) * waistInfluence(y) * .68]);
  profile('base', chest, bodyBands, '#a99279');
  profile('base', neck, [[-.067, .057, .051, -.013], [-.045, .059, .054, -.014], [-.023, .05, .049, -.015], [.016, .041, .04, -.018], [.047, .033, .036, -.018]], skin);
  if (scannedHead) addScan();
  else {
    profile('base', head, [[-.065, 0, 0, .012], [-.058, .033, .037, .015], [-.042, .053, .054, .01], [-.015, .07, .063], [.021, .075, .068], [.052, .068, .066], [.077, .049, .049], [.087, 0, 0]], skin);
    for (const side of [-1, 1]) {
      sphere('base', add(head, [side * .069, -.004, 0]), [.012, .024, .014], skin, 12);
      lines('base', [[side*.017, .01, .063], [side*.033, .013, .065], [side*.047, .012, .059]].map(p=>add(head,p)), '#513d31', .0021);
      lines('base', [[side*.016, .025, .063], [side*.032, .028, .063], [side*.048, .025, .057]].map(p=>add(head,p)), '#5f4637', .0022);
    }
    sphere('base', add(head, [0, -.008, .064]), [.014, .02, .015], skin, 13);
    lines('base', [[-.02, -.031, .059], [0, -.035, .065], [.019, -.031, .059]].map(p=>add(head,p)), '#88614e', .0017);
    const hairRings = [[.072, .063, .06], [.051, .075, .068], [.016, .077, .067], [-.029, .069, .062]].reverse().map(([y, rx, rz], row) =>
      roundRing(add(head, [0, y, -.005]), rx, rz).map(([x, yy, z]) => [x, yy + Math.max(0, (z - head[2]) / rz) * (row < 2 ? .055 : 0), z]));
    loft('hair', hairRings, '#3e332a');
    profile('hair', head, [[.071, .063, .06], [.088, .044, .045], [.096, 0, 0]], '#3e332a');
  }
  const cap = add(head, [0, .023, -.024]);
  profile('hat', cap, [[.049, .082, .086], [.062, .084, .087], [.087, .081, .083], [.112, .065, .069], [.126, .04, .045], [.132, 0, 0]], '#a8724e', { type: 'cotton' });
  const brimBase = add(cap, [0, .054, .057]);
  profile('hat', brimBase, [[-.009, 0, 0], [-.007, .082, .087], [.001, .086, .09], [.008, .081, .088], [.01, 0, 0]], '#936044');
  lines('hat', [[0, .128, -.019], [0, .124, .042], [0, .112, .059], [0, .08, .077]].map(p=>add(cap,p)), '#996846');

  if (!noTop) {
    const bands = [[-.326, .168, .095, 0, .002], [-.315, .175, .101, 0, .004], [-.29, .17, .103, .002, .005], [-.261, .165, .096, .004, .004], [-.222, .16, .096, .006, .004], [-.168, .159, .098, .003, .005], [-.113, .165, .102, .002, .003], [-.056, .178, .115, .004, .003], [-.01, .193, .118, .001, .002], [.035, .207, .112], [.072, .199, .096], [.096, .154, .081], [.114, .105, .067], [.132, .056, .057]].map(([y, x, z, shift = 0, fold]) => {
      const waist = waistInfluence(y);
      return [y - .037 * waist * pose.seated, x, z, shift + (hip[2] - chest[2]) * waist * .68, fold];
    });
    profile(t => t < .25 || t >= .75 ? 'front' : 'back', chest, bands, settings.top, fabric, 52);
    if (settings.garment !== 'tee') {
      profile('collar', neck, [[-.036, .062, .057], [-.025, .065, .06], [-.005, .058, .053]], settings.top, fabric);
      for (const side of [-1, 1]) {
        const fold = [[.014*side, -.025, .071], [.054*side, -.004, .044], [.077*side, -.049, .096], [.071*side, -.094, .123], [.024*side, -.075, .117]].map(p => add(neck, p));
        face('collar', [fold[0], fold[1], fold[2], fold[4]], settings.top, [.15,.15], { ...fabric, accent: -.045 }, [0, .5, .9]);
        face('collar', [fold[4], fold[2], fold[3]], settings.top, [.16,.16], { ...fabric, accent: -.025 }, [side * .19, .1, .96]);
      }
      const placket = [[-.009, -.057, .12], [.009, -.057, .12], [.009, .076, .107], [-.009, .076, .107]].map(p => add(chest, p));
      face('front', placket, settings.top, [.053,.74], { ...fabric, accent: -.055 }, [0, .2, .98]);
      const buttonCount = long ? 6 : 2;
      for (let i = 0; i < buttonCount; i++) {
        const y = .064 - i * .041, z = y > 0 ? .122 : .126 + y * .084;
        sphere('front', add(chest, [0, y, z]), [.0045, .0045, .002], '#eee4ca', 8);
      }
    } else {
      profile('collar', neck, [[-.025, .068, .061], [-.015, .07, .062], [-.004, .058, .053]], settings.top, { ...fabric, accent: -.055 });
    }
    if (settings.garment === 'polo') {
      face('front', [[.066, .006, .108], [.114, .005, .101], [.111, -.052, .102], [.071, -.054, .113]].map(p => add(chest, p)), settings.top, [.115,.58], { ...fabric, accent: -.042 }, [0, .2, .98]);
      lines('front', [[.068, .006, .111], [.09, .004, .108], [.114, .005, .104]].map(p=>add(chest,p)), settings.top, .0018);
    }
  }

  bindings.torso = [torso, add(torso, [0, -.12, 0])];
  bindings.front = [add(torso, [0, 0, .125]), add(torso, [0, -.12, .125])];
  bindings.back = [add(torso, [0, 0, -.11]), add(torso, [0, -.12, -.11])];
  bindings.collar = [add(neck, [0, -.022, .075]), add(neck, [0, -.10, .095])];
  bindings.head = [head, neck];

  if (!settings.hidePants) {
    profile('waist', hip, [[-.088, .173, .104], [-.056, .179, .108], [-.006, .169, .103], [.036, .172, .105], [.059, .166, .101]], settings.pants, pantsFabric);
    profile('waist', hip, [[.037, .174, .106], [.056, .173, .103], [.063, .164, .097]], settings.pants, { ...pantsFabric, accent: -.1 });
    for (const side of [-1, 1]) {
      const origin = add(hip,[side*.023,.031,.113]);
      const points = [[0, 0, 0], [side*.013, -.012, .009], [side*.02,-.039,.015], [side*.016,-.073,.013], [side*.012,-.11,.012]].map(p => add(origin, p));
      lines('cord', points, settings.cord, .0042);
      const end = points.at(-1);
      tube('metal', [end, add(end, [0,-.012,0])], [.005, .0045], settings.metal, { type: 'satin' }, 9);
    }
  }

  for (let i = 0; i < 2; i++) {
    const side = i === 0 ? -1 : 1;
    const joint = name => (i === 0 ? 'right' : 'left') + name;
    const shoulder = add(chest, [side*.169,.049,-.005]);
    const elbow = elbows[i], hand = hands[i];
    tube('base', [shoulder, mix(shoulder, elbow, .24), mix(shoulder, elbow, .64), elbow, mix(elbow, hand, .25), mix(elbow, hand, .58), hand],
      [[.047,.05], [.055,.049], [.043,.04], [.036,.036], [.041,.037], [.031,.03], [.019,.02]], skin, { type: 'skin' }, 28);
    if (!noTop) {
      const mid = mix(shoulder, elbow, .78);
      const wrist = mix(elbow, hand, .91);
      const sleeveStart = add(shoulder, [-side * .049, .019, 0]);
      const sleeveCap = mix(shoulder, elbow, .16);
      if (long) {
        tube(joint('Sleeve'), [sleeveStart, shoulder, sleeveCap, mix(shoulder, elbow, .48), elbow, mix(elbow, hand, .26), mix(elbow, hand, .57), wrist],
          [.043, .064, .074, [.065,.059], [.049,.053], [.052,.048], .044, .033], settings.top, fabric, 34);
        tube(joint('Sleeve'), [mix(elbow, hand, .83), wrist, mix(elbow, hand, .98)], [.036, .035, .03], settings.top, { ...fabric, accent: -.075 });
      } else {
        tube(joint('Sleeve'), [sleeveStart, shoulder, sleeveCap, mix(shoulder, elbow, .36), mix(shoulder, elbow, .61), mid, mix(shoulder, elbow, .855)],
          [.043, .065, .074, [.072,.068], [.067,.062], [.063,.057], [.059,.055]], settings.top, fabric, 34);
        tube(joint('Sleeve'), [mid, mix(shoulder, elbow, .855), mix(shoulder, elbow, .879)], [[.063,.058], [.06,.056], [.057,.053]],
          settings.top, { ...fabric, accent: -.052 }, 34);
      }
    }
    const grip = i === 0 && settings.held !== 'none';
    const palmDirection = unit(mix([0, -1, .19], unit(sub(hand, elbow)), grip ? .15 : .52));
    const palm = add(hand, mul(palmDirection, .024));
    tube('base', [add(hand, mul(palmDirection, -.01)), hand, palm, add(palm, mul(palmDirection, .021))],
      [[.016,.016], [.017,.016], [.021,.014], [.017,.011]], skin, { type: 'skin' }, 26);
    if (grip) {
      object(settings.held, add(hand, [-.006, .005, .033]), 'held');
      for (let finger = 0; finger < 4; finger++) {
        const height = -.032 + finger * .011;
        const points = [[side * .025, height, .025], [side * .03, height, .046], [side * .021, height - .002, .068], [side * .004, height - .003, .075]]
          .map(point => add(hand, point));
        tube('handFront', points, [.0066, .0064, .0056, .0038], skin, { type: 'skin' }, 12);
      }
    } else {
      for (let finger = 0; finger < 4; finger++) {
        const x = side * ((finger - 1.5) * .0098);
        const length = [.021, .033, .037, .028][finger];
        const knuckle = add(add(palm, mul(palmDirection, .017)), [x, 0, .002]);
        tube('base', [knuckle, add(add(knuckle, mul(palmDirection, length * .53)), [0, 0, .004]),
          add(add(knuckle, mul(palmDirection, length)), [-side * .002, 0, .009])],
          [.0064, .0053, .0033], skin, { type: 'skin' }, 12);
      }
      tube('base', [[-side * .015, .008, .009], [-side * .025, -.004, .014], [-side * .028, -.022, .021]].map(point => add(palm, point)),
        [.01, .008, .0047], skin, { type: 'skin' }, 14);
    }
    const legStart = add(hip, [side*.083, -.057, .005]);
    const knee = knees[i], ankle = ankles[i];
    const legPath = [legStart, mix(legStart, knee, .21), mix(legStart, knee, .46), mix(legStart, knee, .73), knee,
      mix(knee, ankle, .15), mix(knee, ankle, .36), mix(knee, ankle, .72), mix(knee, ankle, .89), ankle];
    const legWidths = settings.hidePants ? [[.072,.075],[.073,.075],[.066,.064],[.053,.053],[.047,.048],[.049,.049],[.05,.051],[.04,.045],[.031,.031],[.027,.029]]
      : [[.091,.096],[.1,.093],[.093,.084],[.078,.071],[.073,.069],[.067,.066],[.066,.065],[.058,.06],[.053,.051],[.049,.05]];
    tube(settings.hidePants ? 'base' : joint('Leg'), legPath, legWidths, settings.hidePants ? '#a99279' : settings.pants,
      settings.hidePants ? null : pantsFabric, 40, settings.hidePants ? null : [0,.003,.003,.003,.004,.003,.001,.002,.004,.001]);
    shoe(joint('Shoe'), ankle, side);
    bindings[joint('Sleeve')] = [add(mix(shoulder, elbow, .38), [0, 0, .05]), add(elbow, [0, 0, .04])];
    bindings[joint('Cuff')] = [add(mix(elbow, hand, .9), [0, 0, .035]), add(hand, [0, 0, .035])];
    bindings[joint('Hand')] = [add(hand, [0, -.012, .056]), add(hand, [0, -.1, .056])];
    bindings[joint('Leg')] = [add(mix(legStart, knee, .44), [0, 0, .064]), add(mix(knee, ankle, .4), [0, 0, .06])];
    bindings[joint('Foot')] = [add(ankle, [0, -.01, .09]), add(ankle, [0, -.07, .09])];
  }

  object('necklace', add(neck, [0, -.002, .013]), 'necklace');
  if (pose.seated > .12) {
    const seatHeight = .49 * pose.seated;
    profile('chair', [0, seatHeight, -.158], [[-.025,0,0],[-.025,.205,.17],[.008,.213,.177],[.021,.199,.169],[.021,0,0]], '#a4987e');
    for (const x of [-.156,.156]) for (const z of [-.27, -.04]) {
      tube('chair', [[x,seatHeight-.024,z],[x*1.19,.015,z-.015]], [.015,.011], '#82755e');
    }
  }
  return { faces, bindings };
}

function colorOf(face, normal, texture) {
  const { color, uv, material } = face;
  const light = .5 + .5 * dot(normal, softbox);
  const fill = Math.max(0, dot(normal, bounce));
  const edge = Math.max(0, dot(normal, rim));
  const gloss = material?.type === 'satin' ? .26 * light ** 9 : .04 * light ** 6;
  let shade = .48 + .46 * light + .103 * fill + .14 * edge + gloss + (material?.accent ?? 0);
  let base = rgb(color);
  if (material?.albedo) {
    const naturalSkin = rgb(defaults.skin);
    base = base.map((channel, i) => 287 * (channel / naturalSkin[i]) ** .65);
    shade += .11;
  }
  if (uv && material) {
    const [u, v] = uv;
    if (material.pattern === 'stripe' && Math.floor((v + .04) * 13) % 3 === 1) shade *= .77;
    if (material.pattern === 'panels' && Math.floor(u * 8) % 2 === 1) shade *= .94;
    if (material.type === 'linen') shade += .014 * Math.sin(u * 180 + v * 41);
    if (material.type === 'denim') shade += .018 * Math.sin(u * 88 - v * 94) - .04;
    if (material.type === 'hair') shade += .045 * Math.sin(u * 41 + v * 9);
    if (material.texture && texture) {
      const pos = (Math.floor(v * texture.height) * texture.width + Math.floor(u * texture.width)) * 4;
      if (texture.data[pos + 3] > 15) base = Array.from(texture.data.slice(pos, pos + 3));
    }
  }
  return base.map(n => clamp(n * shade, 0, material?.albedo ? 360 : 255));
}

export function makeScene(settings, pose, view, width, height, layers, assets, texture = null, solo = null) {
  const held = settings.held === 'overlay' && !assets.some(asset => asset.handProp && asset.visible && asset.anchor === 'rightHand') ? 'none' : settings.held;
  const signature = [...Object.values(settings), held, solo, scannedHead];
  if (lastGeometry?.pose !== pose || signature.some((value, i) => value !== lastGeometry.signature[i])) {
    lastGeometry = { pose, signature, data: buildScene({ ...settings, held }, pose, solo) };
  }
  const geometry = lastGeometry.data;
  const visibility = new Map(layers.map(layer => [layer.id, layer.visible]));
  const yaw = view.yaw + (solo ? 0 : pose.rotation), pitch = view.pitch;
  const c = Math.cos(yaw), s = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const rotate = ([x, y, z]) => {
    const xr = x*c + z*s, zr = -x*s + z*c;
    return [xr, y*cp - zr*sp, y*sp + zr*cp];
  };
  const target = solo ? (solo === 'umbrella' ? 1.08 : .93) : .96 - .18 * pose.seated + .25 * Math.max(0, view.zoom - 1);
  const size = solo ? (solo === 'umbrella' ? 1.14 : .42) : 2.08 - .33 * pose.seated;
  const figure = solo ? 'standard' : settings.figure;
  const bodyWidth = figure === 'broad' ? 1.16 : figure === 'tall' ? .92 : 1;
  const bodyHeight = figure === 'tall' ? 1.052 : figure === 'broad' ? .96 : 1;
  const scale = Math.min(width * (solo ? .68 : .81) / (solo ? size : 1.47), height * .955 / size) * view.zoom;
  const projected = new WeakMap(), rotatedNormals = new WeakMap(), skinShades = new WeakMap();
  const project = point => {
    if (projected.has(point)) return projected.get(point);
    const [x,y,z] = point;
    const p = rotate([x * bodyWidth, y * bodyHeight - target, z]);
    const result = [width * .5 + p[0] * scale, height * .49 - p[1] * scale, p[2]];
    projected.set(point, result);
    return result;
  };
  const rotateNormal = normal => {
    if (rotatedNormals.has(normal)) return rotatedNormals.get(normal);
    const result = rotate(unit([normal[0] / bodyWidth, normal[1] / bodyHeight, normal[2]]));
    rotatedNormals.set(normal, result);
    return result;
  };
  const primitives = [];
  for (const face of geometry.faces) {
    if (visibility.get(face.id) === false) continue;
    const normal = rotateNormal(face.normal);
    const doubleSided = face.id === 'held' && (solo === 'custom' || settings.held === 'custom');
    if (normal[2] < -.06 && !doubleSided) continue;
    const points = face.points.map(project);
    const shades = face.normals?.map(rotateNormal) ?? points.map(() => doubleSided && normal[2] < 0 ? mul(normal, -1) : normal);
    const type = face.material?.type;
    const grain = type === 'linen' ? .57 : type === 'cotton' || type === 'denim' ? .34 : type === 'hair' ? .25 : 0;
    const colors = shades.map(value => {
      if (!face.material?.albedo || type !== 'skin') return colorOf(face, value, texture);
      if (!skinShades.has(value)) skinShades.set(value, colorOf(face, value, texture));
      return skinShades.get(value);
    });
    primitives.push({ id: face.id, points, colors, albedo: face.material?.albedo, uv: face.coordinates, grain });
  }
  if (!solo) {
    for (const asset of assets) {
      if (!asset.visible || !asset.anchor || !geometry.bindings[asset.anchor]) continue;
      if (asset.handProp && settings.held !== 'overlay') continue;
      const [pivot, direction] = geometry.bindings[asset.anchor].map(project);
      const angle = Math.atan2(direction[1] - pivot[1], direction[0] - pivot[0]) - Math.PI / 2;
      const facing = Math.cos(yaw + (asset.anchor === 'back' ? Math.PI : 0));
      if (facing <= .035) continue;
      const length = scale * asset.scale;
      const aspect = asset.image.width / asset.image.height;
      const w = Math.min(1, aspect) * length, h = Math.min(1, 1 / aspect) * length;
      const z = asset.handProp ? -.011 : .018;
      primitives.push({ id: asset.id, asset, x: pivot[0] + scale * asset.offsetX, y: pivot[1] + scale * asset.offsetY, angle, w: w * Math.max(.12, facing), h, z: pivot[2] + z });
    }
  }
  const overlayStart = primitives.findIndex(part => part.asset);
  if (overlayStart >= 0) primitives.splice(overlayStart, primitives.length, ...primitives.slice(overlayStart).sort((a,b) => a.z - b.z));
  const floor = project([0, 0, 0]);
  return { primitives, floor, scale, solo };
}

export function drawScene(ctx, scene, shadow = false) {
  if (shadow && !scene.solo) {
    const [x,y] = scene.floor;
    const radius = scene.scale * .3;
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(1, .23);
    const gradient = ctx.createRadialGradient(0,0,0,0,0,radius);
    gradient.addColorStop(0,'#3a3d2c52');
    gradient.addColorStop(1,'#4d503600');
    ctx.fillStyle = gradient;
    ctx.fillRect(-radius,-radius,radius*2,radius*2);
    ctx.restore();
  }
  renderGeometry(ctx, scene.primitives);
}
