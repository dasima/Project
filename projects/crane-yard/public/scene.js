// 离线正交三维视图。模型尺寸只用于示意，设备坐标映射为场内归一化位置。
// 三角形深度缓冲同时记录对象编号，用于被遮挡物体的点选判定。
const { abs, sin, cos, min, max, sqrt, floor, ceil, PI, hypot } = Math
const clamp = (n, a, b) => min(max(n, a), b)
const mapX = x => (clamp(Number(x) || 0, 0, 1) - .5) * 84
const mapZ = z => (clamp(Number(z) || 0, 0, 1) - .5) * 31
const pilePos = i => [(i % 3 - 1) * 28, i < 3 ? -7.75 : 7.75]
const light = (color, k) => (min(255, (color >> 16) * k) << 16) |
    (min(255, ((color >> 8) & 255) * k) << 8) | min(255, (color & 255) * k)
const rgba = n => 0xff000000 | ((n & 255) << 16) | (n & 0xff00) | (n >> 16)
const hash = (x, y, seed) => {
  let v = Math.imul(x, 1597334677) ^ Math.imul(y, 3812015801) ^ seed
  v = Math.imul(v ^ (v >>> 16), 0x45d9f3b)
  return ((v ^ (v >>> 16)) >>> 0) / 4294967296
}
function noise(x, y, seed) {
  const ix = floor(x), iy = floor(y)
  const u = x - ix, v = y - iy
  const a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v)
  return (hash(ix, iy, seed) * (1 - a) + hash(ix + 1, iy, seed) * a) * (1 - b) +
         (hash(ix, iy + 1, seed) * (1 - a) + hash(ix + 1, iy + 1, seed) * a) * b
}

// 每个网格顶点依次存储 x、y（高度）、z，面使用 0xRRGGBB 颜色。
function model() {
  const points = [], faces = []
  let object = 0
  function point(x, y, z) { points.push(x, y, z); return points.length - 3 }
  function tri(a, b, c, color) { faces.push(a, b, c, rgba(color), object) }
  function quad(a, b, c, d, color) { tri(a, b, c, color); tri(c, d, a, color) }
  function box(x, y, z, w, h, d, color) {
    const l = x - w / 2, r = x + w / 2, f = z + d / 2, n = z - d / 2, t = y + h / 2, s = y - h / 2
    const a = point(l, t, n), b = point(r, t, n), c = point(r, t, f), e = point(l, t, f)
    const p = point(l, s, n), q = point(r, s, n), v = point(r, s, f), u = point(l, s, f)
    quad(a, b, c, e, light(color, 1.22))
    quad(p, q, v, u, light(color, .46))
    quad(a, p, q, b, light(color, .78))
    quad(e, u, v, c, light(color, .87))
    quad(a, p, u, e, light(color, 1.02))
    quad(b, q, v, c, light(color, .7))
  }
  // 任意方向杆件，也用于钢丝绳与轮组。
  function tube(x, y, z, u, v, w, r, color, count = 5) {
    const dx = u - x, dy = v - y, dz = w - z, l = hypot(dx, dy, dz)
    if (l < .0001) return
    const horizontal = hypot(dx, dz)
    const ax = horizontal ? dz / horizontal : 1, az = horizontal ? -dx / horizontal : 0
    const bx = dy * az / l, by = (dz * ax - dx * az) / l, bz = -dy * ax / l
    const start = points.length
    for (let i = 0; i < count; i++) {
      const t = PI * 2 * i / count, a = r * cos(t), b = r * sin(t)
      const px = ax * a + bx * b, py = by * b, pz = az * a + bz * b
      point(x + px, y + py, z + pz); point(u + px, v + py, w + pz)
    }
    for (let i = 0; i < count; i++) {
      const a = start + i * 6, b = start + ((i + 1) % count) * 6
      const k = .89 + .34 * (points[a + 1] + points[b + 1] - 2 * y) / (2 * r) -
        .17 * (points[a] + points[b] - 2 * x) / (2 * r)
      quad(a, b, b + 3, a + 3, light(color, k))
      if (i && i < count - 1) { tri(start, a, b, color); tri(start + 3, a + 3, b + 3, light(color, .82)) }
    }
  }
  return { points, faces, point, tri, quad, box, tube, id(n) { object = n } }
}

// 多尺度高程噪声叠加不规则脊线，体量随库存变化。法线与颗粒明暗烘焙到各三角面。
function stockpile(m, pile, index) {
  const [cx, cz] = pilePos(index), seed = (index + 23) * 381993
  const ratio = clamp(pile.stock / max(1, pile.capacity), 0, 1)
  if (!ratio) return .1
  const {point, tri, points} = m
  const color = /焦|煤|炭/.test(pile.material) ? 0x4d5360 :
    /石灰|白云|灰岩/.test(pile.material) ? 0xbab8af : /砂|沙/.test(pile.material) ? 0xc29966 :
    /铁|矿/.test(pile.material) ? 0xb26745 : 0x978271
  const span = .66 + Math.pow(ratio, .32) * .35
  const h = 1.3 + 5.5 * Math.pow(ratio, .58)
  const cols = 86, rows = 48
  const grid = new Int32Array((cols + 1) * (rows + 1))
  let peak = 0
  const face = (a, b, c, random) => {
    if (points[a + 1] <= 0 && points[b + 1] <= 0 && points[c + 1] <= 0) return
    const ux = points[b] - points[a], uy = points[b + 1] - points[a + 1], uz = points[b + 2] - points[a + 2]
    const vx = points[c] - points[a], vy = points[c + 1] - points[a + 1], vz = points[c + 2] - points[a + 2]
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx
    const normal = (-.59 * x + .79 * y - .27 * z) / (sqrt(x * x + y * y + z * z) || 1)
    const diffuse = .55 + .71 * max(0, normal) + .12 * normal
    const shade = (.77 + .21 * min(1, points[a + 1] / 3) + .19 * random) * diffuse
    tri(a, b, c, light(color, shade))
  }
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= cols; i++) {
      const u = (i + (hash(i, j, seed + 1) - .5) * .55) / cols * 2 - 1
      const v = (j + (hash(i, j, seed + 2) - .5) * .55) / rows * 2 - 1
      const x = u * 13.55 * span, z = v * 7.4 * span
      const wobble = noise(u * 3, v * 1.5, seed) - .5
      const ridge = .13 * sin(u * 5 + index * 7) + .15 * wobble
      const r = hypot(max(0, abs(u) - .28) / .72, v - ridge)
      const base = 1.015 - r + .24 * wobble + .08 * cos(10 * u + index * 3)
      const detail = (noise(x * .65, z * .65, seed + 3) - .5) * .55 +
        (noise(x * 1.8, z * 1.8, seed + 5) - .5) * .31 + .21 * (hash(i, j, seed) - .5)
      const height = max(-.02, min(base * h + detail, (1 - max(abs(u), abs(v))) * 17, 7.2))
      peak = max(peak, height)
      const k = j * (cols + 1) + i
      grid[k] = point(cx + x, height, cz + z)
      if (j && i) {
        const a = grid[k - cols - 2], b = grid[k - cols - 1], c = grid[k], d = grid[k - 1]
        if (hash(i, j, seed + 6) > .5) {
          face(a, d, b, hash(i, j, seed + 8)); face(b, d, c, hash(i, j, seed + 9))
        } else {
          face(a, d, c, hash(i, j, seed + 8)); face(a, c, b, hash(i, j, seed + 9))
        }
      }
    }
  }
  return peak
}

const gold = 0xffac17, edge = 0xffcb4e, dark = 0x243344, steel = 0x879cb1
function yard(piles, selected) {
  const m = model(), {box, tube, point, quad, id} = m
  const peaks = []
  box(0, -1.18, 0, 90.1, .35, 39.45, 0x1c2b3a)
  box(0, -.67, 0, 91, .85, 40, 0x53677e)
  box(0, -.18, 0, 91.3, .35, 40.3, 0x697d8c)
  // 纵向伸缩缝、边界与黄色地标。
  for (let i = -7; i <= 7; i++) box(i * 6, .01, 0, .042, .01, 40, 0x445365)
  for (let i = -4; i <= 4; i++) box(0, .01, i * 4.5, 91, .01, .045, 0x495a68)
  for (const s of [-1, 1]) {
    box(0, .035, s * 19.65, 90, .045, .105, 0xffc54f)
    box(0, .04, s * 16.15, 86, .045, .14, 0xe2a63c)
    box(44.55 * s, .04, 0, .15, .045, 39.3, 0xe2a63c)
    for (let x = -43; x < 44; x += 2.2) box(x, .047, s * 18.8, 1.15, .035, .09, 0xc0ccd0)
    for (const x of [-39, -11, 17, 39]) {
      box(x, .055, 16.95 * s, 5.55, .035, .68, 0x25374b)
      for (let a = -2.6; a < 2.1; a += .65) {
        const p = x + a, z = 16.95 * s
        quad(point(p, .08, z - .34), point(p + .3, .08, z - .34),
          point(p + .64, .08, z + .34), point(p + .34, .08, z + .34), 0xfac445)
      }
    }
  }
  piles.forEach((pile, i) => {
    const [x, z] = pilePos(i)
    id(i + 1)
    box(x, .013, z, 27.72, .038, 15.22, 0x566572)
    peaks.push(stockpile(m, pile, i))
    if (pile.id === selected || !pile.enabled || pile.warning) {
      const color = pile.id === selected ? 0x42dcff : pile.enabled ? 0xe79434 : 0xc35850
      for (const s of [-1, 1]) {
        box(x + s * 13.67, .12, z, .22, .08, 14.7, color)
        box(x, .12, z + s * 7.37, 27.55, .08, .23, color)
      }
    }
  })
  id(0)
  for (let x = -42; x <= 42; x += 28) {
    box(x, .65, 0, .32, 1.3, 31.4, 0x98a4ad)
    box(x, 1.3, 0, .37, .12, 31.4, 0xc2c6c7)
    for (let z = -15.5; z <= 15.5; z += 3.875) box(x, .59, z, .58, 1.18, .28, 0x708398)
  }
  for (const s of [-1, 0, 1]) {
    const h = s ? .78 : 1.28
    box(0, h / 2, s * 15.5, 84.4, h, .28, 0x8e9ca8)
    box(0, h, s * 15.5, 84.4, .09, .36, 0xc4ccd3)
    for (let x = -42; x <= 42; x += 3.5) box(x, h / 2, s * 15.5, .19, h, .44, 0x6f8598)
  }
  // 轨道梁沿长边，腹板、上下翼缘、支柱、加劲肋、缓冲挡块分别建模。
  for (const s of [-1, 1]) {
    const z = 17.76 * s
    for (let i = -3; i <= 3; i++) {
      const x = i * 14
      box(x, .27, z, 1.88, .54, 1.93, 0x9ca9b1)
      box(x, .61, z, 1.27, .2, 1.26, 0x364b61)
      box(x, 4.55, z, .29, 7.95, .79, 0x526b84)
      for (const t of [-1, 1]) {
        box(x, 4.55, z + .4 * t, .84, 7.97, .15, steel)
        if (abs(x + t * 2) < 44.1) tube(x, 6.55, z, x + t * 2, 8.52, z, .14, 0x8196ad, 4)
      }
      box(x, 8.43, z, 1.3, .26, 1.25, 0x8a9dac)
      box(x, 1.13, z, .9, .81, .99, 0xf1ac33)
      box(x, 1.12, z, .92, .19, 1.02, dark)
    }
    box(0, 8.67, z, 89, .16, 1.06, 0x71889d)
    box(0, 9.09, z, 89, .73, .36, 0x566e87)
    box(0, 9.47, z, 89, .17, 1.12, 0x9badbd)
    box(0, 9.61, z, 89, .17, .31, 0x31455a)
    box(0, 9.77, z, 89, .19, .23, 0xc2cad2)
    for (let x = -44; x <= 44; x += 2) box(x, 9.03, z, .09, .78, .78, 0x91a5b6)
    for (const x of [-44, 44]) {
      box(x, 10.02, z, .82, .9, 1.05, gold)
      box(x, 10.09, z, .85, .2, 1.08, dark)
    }
  }
  return { ...m, peaks }
}
function machine(m, crane, i) {
  const { box, tube, id, point, quad } = m
  const x = mapX(crane.x), z = mapZ(crane.z)
  id(10 + i)
  const alarm = crane.fault || ['故障', '急停'].includes(crane.status)
  const lamp = alarm ? 0xff524d : crane.status === '运行中' ? 0x25ffbf : 0x65d5ff
  for (const s of [-1, 1]) {
    const end = 17.76 * s
    // 大车端梁、车轮及端部缓冲器。
    box(x, 10.49, end, 6.22, .91, 1.35, gold)
    box(x, 10.09, end, 6.31, .16, 1.4, 0xd6690a)
    for (const a of [-1, 1]) {
      tube(x + a * 2.34, 10.2, end - .76, x + a * 2.34, 10.2, end + .76, .44, dark, 9)
      tube(x + a * 2.34, 10.2, end - .83, x + a * 2.34, 10.2, end + .83, .22, steel, 9)
      box(x + a * 3.28, 10.52, end, .42, .52, .82, dark)
    }
    box(x, 10.55, end + .7 * s, 2.05, .54, .09, 0x1b2736)
    for (let l = -.96; l < .8; l += .53)
      tube(x + l, 10.34, end + .77 * s, x + l + .24, 10.77, end + .77 * s, .1, edge, 4)
    // 双主梁、加劲板、小车轨道、侧边检修通道和防护栏。
    const gx = x + 1.35 * s
    box(gx, 11.65, 0, .98, 1.62, 36.55, gold)
    box(gx, 10.98, 0, 1.15, .19, 36.66, 0xd7740b)
    box(gx, 12.43, 0, 1.14, .13, 36.66, edge)
    box(gx, 12.57, 0, .23, .19, 36.12, 0x677281)
    box(gx + s * .86, 11.45, 0, .87, .14, 35.85, 0xe08a16)
    for (let j = -17.7; j < 18; j += 1.97) {
      box(gx + s * .5, 11.7, j, .12, 1.41, .105, 0xe78b11)
      box(gx + s * 1.25, 12.03, j, .074, 1.22, .075, edge)
    }
    for (const level of [12.06, 12.63]) box(gx + s * 1.25, level, 0, .082, .08, 35.82, edge)
    for (const stop of [-17.62, 17.62]) box(gx, 12.72, stop, .6, .43, .46, dark)
    box(x, 11.74, 17 * s, 3, 1.41, .71, gold)
    box(x, 12.47, 17 * s, 3.65, .26, 1.08, edge)
    // 小车滑轮、卷筒和减速电机。
    box(x + s * 1.33, 13.03, z, .73, .63, 4.44, 0xfbb02a)
    for (const a of [-1, 1])
      tube(x + s * 1.33 - .48, 12.93, z + a * 1.64, x + s * 1.33 + .48, 12.93, z + a * 1.64, .35, dark, 10)
    tube(x - .93, 13.75, z + s * .88, x + .93, 13.75, z + s * .88, .54, 0x536574, 12)
    for (const t of [-1, 1]) box(x + t * .98, 13.7, z + s * .88, .16, 1.11, 1.21, gold)
    tube(x + 1.13, 13.79, z + s * .88, x + 1.77, 13.79, z + s * .88, .36, 0x354557, 9)
  }
  box(x, 13.23, z, 3.91, .35, 4.47, 0xc07618)
  box(x - 1.55, 13.82, z, .93, 1.18, 3.61, 0xffb62b)
  box(x - 1.55, 14.44, z, 1.02, .13, 3.72, edge)
  box(x - 1.55, 14.65, z, .35, .34, .4, lamp)
  // 司机室与偏置登梯。
  box(x + 1.51, 10.88, 13.41, 2.47, .28, 3.17, 0xca6d0b)
  box(x + 1.51, 9.52, 13.41, 2.05, 2.68, 2.52, gold)
  box(x + 1.51, 9.74, 13.41, 2.16, 1.61, 2.61, 0x253d56)
  box(x + 1.51, 9.98, 13.41, 2.18, .82, 2.64, 0x497798)
  for (const t of [-1, 1]) {
    box(x + 1.51 + t * 1.04, 9.79, 13.41, .1, 1.7, .13, gold)
    for (const s of [-1, 1]) box(x + 1.51 + t * 1.04, 9.79, 13.41 + s * 1.26, .13, 1.7, .14, gold)
  }
  box(x + 1.51, 8.14, 13.41, 2.21, .24, 2.61, dark)
  box(x + 1.51, 8.05, 14.59, 1.09, .16, .3, 0xfff5ae)
  // 钢丝绳与两片弧形抓斗，仿真进度决定卷扬高度。
  const phase = (Number(crane.progress) || 0) * .19
  const lift = crane.taskId ? .58 * (sin(phase) + 1) : .7
  const y = 8.43 + lift
  const open = crane.grab?.includes('开') ? .48 : .03
  for (const t of [-1, 1]) {
    for (const s of [-1, 1]) {
      tube(x + t * .76, 13.13, z + s * .97, x + t * .55, y + .52, z + s * .41, .054, 0x121d28, 4)
      tube(x + t * .51, y + .22, z + s * .35, x + t * .93, y - .86, z + s * (1.12 + open), .087, 0x778496, 5)
    }
    const shape = [[.03, -1.76], [.83, -1.71], [1.43, -1.29], [1.44, -.79], [.93, -.52], [.08, -1.34]]
    let last = null
    for (const [a, b] of [...shape, shape[0]]) {
      const l = point(x - .96, y + b, z + (a + open) * t)
      const r = point(x + .96, y + b, z + (a + open) * t)
      if (last) quad(last[0], last[1], r, l, b > -1.5 ? 0xbd6e16 : 0x283749)
      last = [l, r]
    }
    for (const s of [-1, 1]) {
      const verts = shape.map(([a, b]) => point(x + s * .96, y + b, z + (a + open) * t))
      for (let j = 1; j < verts.length - 1; j++) m.tri(verts[0], verts[j], verts[j + 1], 0xe19228)
      tube(x + s, y - .64, z + (1.13 + open) * t, x + s, y - 1.56, z + (.36 + open) * t, .081, dark)
    }
  }
  box(x, y + .36, z, 1.42, .62, 1.07, gold)
  box(x, y + .57, z, 1.52, .12, 1.13, dark)
  tube(x - 1.05, y - .83, z, x + 1.05, y - .83, z, .21, steel, 8)
}

function raster(mesh, camera, frame) {
  const { points, faces } = mesh
  const { width, height, pixels, depth, ids } = frame
  const { c, s, a, b, scale, ox, oy } = camera
  const v = new Float32Array(points.length)
  for (let i = 0; i < points.length; i += 3) {
    const x = points[i], y = points[i + 1], z = points[i + 2], d = s * x + c * z
    v[i] = ox + (c * x - s * z) * scale
    v[i + 1] = oy + (a * d - b * y) * scale
    v[i + 2] = b * d + a * y
  }
  for (let i = 0; i < faces.length; i += 5) {
    let p = faces[i], q = faces[i + 1], r = faces[i + 2], swap
    if (v[p + 1] > v[q + 1]) { swap = p; p = q; q = swap }
    if (v[q + 1] > v[r + 1]) { swap = q; q = r; r = swap }
    if (v[p + 1] > v[q + 1]) { swap = p; p = q; q = swap }
    const y0 = v[p + 1], y1 = v[q + 1], y2 = v[r + 1]
    const top = max(0, ceil(y0)), bottom = min(height, ceil(y2))
    if (top >= bottom) continue
    const x0 = v[p], x1 = v[q], x2 = v[r]
    if (max(x0,x1,x2) < 0 || min(x0,x1,x2) >= width) continue
    const z0 = v[p + 2], z1 = v[q + 2], z2 = v[r + 2], color = faces[i + 3], id = faces[i + 4]
    const slope = (x2 - x0) / (y2 - y0), rate = (z2 - z0) / (y2 - y0)
    const dx = x1 - x0 - (y1 - y0) * slope
    if (abs(dx) < 1e-7) continue
    const dz = (z1 - z0 - (y1 - y0) * rate) / dx
    for (let row = top; row < bottom; row++) {
      const left = x0 + (row - y0) * slope
      const right = row < y1 ? x0 + (row - y0) * (x1 - x0) / (y1 - y0) :
        x1 + (row - y1) * (x2 - x1) / (y2 - y1)
      const from = max(0, ceil(min(left, right))), to = min(width, ceil(max(left, right)))
      let z = z0 + rate * (row - y0) + (from - left) * dz
      const end = row * width + to
      for (let k = row * width + from; k < end; k++, z += dz) {
        if (z > depth[k]) { pixels[k] = color; depth[k] = z; ids[k] = id }
      }
    }
  }
}

// 从深度缓冲还原表面坐标，给轨道、天车与抓斗投下随视角和位置变化的软阴影。
function shadow(camera, frame, cranes) {
  const { width, height, pixels, depth, ids } = frame
  const { c, s, a, b, scale, ox, oy } = camera
  const bridges = cranes.map(crane => [mapX(crane.x), mapZ(crane.z)])
  for (let y = 0; y < height; y++) {
    const v = (y - oy) / scale
    for (let x = 0, i = y * width; x < width; x++, i++) {
      if (depth[i] < -1e4) continue
      const h = a * depth[i] - b * v
      if (h > 8.3 || h < -.05) continue
      const u = (x - ox) / scale, t = b * depth[i] + a * v
      const wx = c * u + s * t, wz = c * t - s * u
      const qx = wx - (11.5 - h) * .56, qz = wz - (11.5 - h) * .30
      let darken = 0
      if (abs(qz) < 18.8) {
        for (let j = 0; j < bridges.length; j++) {
          const d = abs(qx - bridges[j][0])
          if (d < 3) {
            const f = abs(qz - bridges[j][1]) < 2.3 ? .35 : .13
            darken = max(darken, min(1, (3 - d) * 2) * (f + .18 * max(0, 1 - abs(d - 1.35))))
          }
        }
      }
      const rail = abs(abs(wz - (9.4 - h) * .3) - 17.76)
      if (rail < 1.05) darken = max(darken, .32 * min(1, (1.05 - rail) * 2))
      if (h < 1.6 && ids[i]) {
        const dist = min(abs(14 - abs(wx) % 28), abs(wz), abs(15.5 - abs(wz)))
        darken += .28 * max(0, 1 - dist / 1.2)
      }
      if (!darken) continue
      const col = pixels[i], k = 1 - darken
      pixels[i] = 0xff000000 | ((col & 255) * k) | ((((col >>> 8) & 255) * k) << 8) |
        ((((col >>> 16) & 255) * (k + .06)) << 16)
    }
  }
}
const statusColor = crane => (crane.fault || ['故障','急停'].includes(crane.status)) ? '#ff7168' :
  crane.status === '运行中' ? '#34e1ad' : crane.status === '检修' ? '#f3b850' : '#65baf9'
const family = 'system-ui,"Microsoft YaHei",sans-serif'
const round = (ctx, x, y, w, h, r) => {
  ctx.beginPath(); ctx.roundRect(x, y, w, h, r); ctx.fill(); ctx.stroke()
}
function backdrop(ctx, w, h, project, zoom) {
  const gradient = ctx.createRadialGradient(w * .48, h * .45, 10, w * .48, h * .45, max(w * .63, h * .64, 11))
  gradient.addColorStop(0, '#1e354f'); gradient.addColorStop(1, '#0e1c2e')
  ctx.fillStyle = gradient; ctx.fillRect(0, 0, w, h)
  const step = zoom >= 2 ? 2 : 4
  for (const major of [false, true]) {
    ctx.beginPath()
    for (let i = -90; i <= 90; i++) {
      if ((i % 5 === 0) !== major) continue
      ctx.moveTo(...project(i * step, -1.56, -360)); ctx.lineTo(...project(i * step, -1.56, 360))
      ctx.moveTo(...project(-360, -1.56, i * step)); ctx.lineTo(...project(360, -1.56, i * step))
    }
    ctx.strokeStyle = major ? 'rgba(101,154,197,.145)' : 'rgba(99,151,198,.085)'
    ctx.lineWidth = .83; ctx.stroke()
  }
  ctx.save()
  ctx.shadowColor = 'rgba(0,5,16,.95)'; ctx.shadowBlur = 24; ctx.shadowOffsetY = 9
  ctx.beginPath(); ctx.moveTo(...project(-45.1,-1.43,-19.7))
  for (const [x,z] of [[45.1,-19.7],[45.1,19.7],[-45.1,19.7]]) ctx.lineTo(...project(x,-1.43,z))
  ctx.closePath(); ctx.fillStyle='#0a1322'; ctx.fill(); ctx.restore()
}

function markers(ctx, w, h, state, project, peaks, viewing, angle, scale) {
  const hit = [], {piles, cranes, selected, filter, labels} = state
  if (!labels) return hit
  const compact = w < 645 || h < 320
  const candidates = []
  for (const crane of cranes) {
    if (filter && filter !== crane.id && filter !== (crane.z < .5 ? 'A区' : 'B区')) continue
    const [px, py] = project(mapX(crane.x), 14.6, mapZ(crane.z))
    const name = crane.name || crane.id
    const short = compact && w < 450
    const text = short ? crane.id : name
    const sub = short ? '' : crane.status
    const color = statusColor(crane)
    ctx.font = '600 12px ' + family
    const width = ceil(ctx.measureText(text).width + (sub ? ctx.measureText(sub).width + 11 : 0)) + 32
    const offset = min(py - 6, max(46, scale * 7.5))
    candidates.push({ id:crane.id, px, py, width, height: 27, text, sub, color, offsets:[[0,-offset], [45,-47],[-45,-47],[0,42]], crane:true })
  }
  if (viewing !== 'camera') piles.forEach((pile, i) => {
    if (filter && filter !== pile.id && filter !== pile.id[0]+'区') return
    const [x,z] = pilePos(i)
    const [px,py] = project(x, max(1.2, peaks[i] * .69), z)
    const text = pile.id
    const sub = compact && w < 520 ? '' : (pile.material || '').slice(0, 7)
    const color = pile.enabled === false ? '#ff8778' : pile.warning ? '#ffc15d' : '#b5d8f2'
    ctx.font = '500 11px ' + family
    const width = ceil(ctx.measureText(text).width + (sub ? ctx.measureText(sub).width + 7 : 0)) + 19
    const d = (i < 3 ? -1 : 1) * (cos(angle) < 0 ? -1 : 1)
    const reach = min(61, max(27, scale * 5.5))
    const bias = (i % 3 - 1) * min(57, scale * 8)
    const offsets = [[bias, d * reach], [bias * 1.4, d * 30], [0, d * reach], [-bias, d * 39], [0,-d * 32], [45,-d * 24], [-45,-d * 24]]
    candidates.push({ id:pile.id, px, py, width, height: 23, text, sub, color, offsets })
  })
  candidates.sort((a,b) => Number(b.id === selected) - Number(a.id === selected))
  for (const c of candidates) {
    const {id, px, py, width, height, text, sub, color, offsets, crane} = c
    if (px < -14 || px > w + 14 || py < -15 || py > h + 12 || width > w - 8) continue
    const active = id === selected
    let rect
    for (const [dx,dy] of offsets) {
      const x = Math.round(clamp(px + dx - width / 2, 6, w - 6 - width)) + .5
      const y = Math.round(clamp(py + dy - height / 2, 6, h - 3 - height)) + .5
      if (!hit.some(o => x < o.x + o.width + 5 && x + width > o.x - 5 && y < o.y + o.height + 4 && y + height > o.y - 4)) {
        rect = { id, x, y, width, height }; break
      }
    }
    if (!rect) continue
    const { x,y } = rect
    hit.push(rect)
    const lx = clamp(px, x + 9, x + width - 9), ly = py < y ? y : y + height
    ctx.save()
    ctx.beginPath(); ctx.moveTo(px,py); ctx.lineTo(lx,ly)
    ctx.lineWidth = 2.4; ctx.strokeStyle = 'rgba(4,14,28,.5)'; ctx.stroke()
    ctx.lineWidth = 1; ctx.strokeStyle = active ? '#50d4ff' : (crane ? color : '#d9ebffb0'); ctx.stroke()
    ctx.beginPath(); ctx.arc(px,py,crane ? 3.4 : 2.3,0,2 * PI)
    ctx.fillStyle = crane ? color : '#ebf7ff'; ctx.fill()
    ctx.strokeStyle = '#173143'; ctx.lineWidth = 1.2; ctx.stroke()
    ctx.shadowColor = '#0006'; ctx.shadowBlur = 7; ctx.shadowOffsetY = 2
    ctx.fillStyle = active ? '#0c4366f5' : crane ? '#09192eef' : '#0c1e31de'
    ctx.strokeStyle = active ? '#43d4ff' : crane ? color + 'b0' : '#98b8d25e'
    ctx.lineWidth = 1; round(ctx,x,y,width,height,5)
    ctx.shadowBlur = 0; ctx.shadowOffsetY = 0
    let tx = x + 9
    if (crane) {
      ctx.beginPath(); ctx.arc(tx + 3, y + height / 2, 3.25, 0, 2 * PI)
      ctx.fillStyle = color; ctx.fill(); tx += 13
    }
    ctx.textBaseline = 'middle'
    ctx.font = (crane ? '600 12px ' : '600 11px ') + family
    ctx.fillStyle = crane ? '#f6fbff' : color
    ctx.fillText(text, tx, y + height / 2)
    if (sub) {
      tx += ctx.measureText(text).width + (crane ? 10 : 6)
      ctx.font = (crane ? '500 12px ' : '500 11px ') + family
      ctx.fillStyle = crane ? color : '#ecf5ff'; ctx.fillText(sub, tx, y + height / 2)
    }
    ctx.restore()
  }
  return hit
}

export function createScene(container, {onSelect = () => {}, monitor = false} = {}) {
  const canvas = document.createElement('canvas'), layer = document.createElement('canvas')
  canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:none;cursor:grab;user-select:none'
  canvas.setAttribute('role','img')
  canvas.setAttribute('aria-label','三维料场，可拖动旋转，按 Shift 拖动平移，滚轮缩放，点选料堆和天车')
  container.appendChild(canvas)
  const ctx = canvas.getContext('2d'), buffer = layer.getContext('2d')
  const state = {piles:[],cranes:[],selected:'',labels:true,filter:'',interactive:!monitor}
  const tip = document.createElement('div')
  tip.setAttribute('role', 'tooltip')
  tip.style.cssText = 'position:absolute;pointer-events:none;z-index:4;border:1px solid #45647e;border-radius:6px;background:#071729f2;color:#e0eeff;padding:8px 11px;box-shadow:0 4px 14px #0004;font:12px/1.7 ' + family + ';white-space:pre-line;max-width:90%;text-align:left'
  tip.hidden = true
  const previousPosition = container.style.position
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative'
  container.appendChild(tip)
  let hover = null
  function showTip(e) {
    if (!e || !state.labels || e.pointerType === 'touch') { tip.hidden = true; hover = null; return }
    hover = e
    const id = hit(e)
    canvas.style.cursor = id && state.interactive ? 'pointer' : 'grab'
    const p = state.piles.find(p => p.id === id), c = state.cranes.find(c => c.id === id)
    if (!id || (!p && !c)) { tip.hidden = true; return }
    const fmt = n => Number(n).toLocaleString('zh-CN', {maximumFractionDigits: 3})
    const lines = c ? [
      [c.name || c.id, c.status, c.mode].filter(Boolean).join('　'),
      [c.taskId, c.taskId && c.progress + '%', c.direction].filter(Boolean).join('　'),
      c.fault
    ] : [
      [p.id, p.name, p.material].filter(Boolean).join('　'),
      '库存 ' + fmt(p.stock) + ' t　容量 ' + fmt(p.capacity) + ' t',
      [p.enabled === false ? '已停用' : '可作业', p.warning].filter(Boolean).join('　')
    ]
    const text = lines.filter(Boolean).join('\n')
    if (tip.textContent !== text) tip.textContent = text
    tip.hidden = false
    const rect = canvas.getBoundingClientRect()
    const tx = e.clientX - rect.left, ty = e.clientY - rect.top
    const tw = tip.offsetWidth, th = tip.offsetHeight
    tip.style.left = max(4, tx + tw + 22 > rect.width ? tx - tw - 12 : tx + 14) + 'px'
    tip.style.top = max(4, ty + th + 26 > rect.height ? ty - th - 14 : ty + 16) + 'px'
  }
  let viewName = 'home', angle = .34, elevation = .595, zoomLevel = 1
  let panX = 0, panY = 0, target = '', drag = false, frameId = 0, cancelQuality = 0
  let scene, frame, lastScene, markersHit = [], disposed = false, quality = true
  const pointers = new Map()
  const find = id => {
    const i = state.piles.findIndex(p => p.id === id)
    if (i >= 0) {
      const [x,z] = pilePos(i)
      return [x, 2.8, z]
    }
    const crane = state.cranes.find(c => c.id === id)
    return crane ? [mapX(crane.x), 8.7, mapZ(crane.z)] : [0,5.5,0]
  }
  const render = () => {
    frameId = 0
    const w = container.clientWidth, h = container.clientHeight
    if (w < 2 || h < 2 || disposed) return
    const dpi = min(2, window.devicePixelRatio || 1)
    if (canvas.width !== Math.round(w * dpi) || canvas.height !== Math.round(h * dpi)) {
      canvas.width = Math.round(w * dpi); canvas.height = Math.round(h * dpi)
    }
    const room = max(h * .8, h - (monitor ? 0 : 36))
    const c = cos(angle), s = sin(angle), a = sin(elevation), b = cos(elevation)
    const pad = viewName === 'camera' ? 0 : 10
    const fit = min((w - pad * 2) / (92 * abs(c) + 41 * abs(s)),
                    (room - pad * 2) / (a * (92 * abs(s) + 41 * abs(c)) + 14.5 * b))
    const scale = max(.01, viewName === 'camera' ? min(w / 25, room / 17) * zoomLevel : fit * zoomLevel)
    const center = viewName === 'camera' ? (state.cranes.find(c => c.id === state.selected) || state.cranes[0])?.id : target
    const [x0,y0,z0] = find(center)
    const ox = w / 2 + panX - (c * x0 - s * z0) * scale
    const oy = room / 2 + panY - ((s * x0 + c * z0) * a - b * y0) * scale
    const project = (x,y,z) => [ox + (c * x - s * z) * scale, oy + ((s * x + c * z) * a - b * y) * scale]
    ctx.setTransform(dpi,0,0,dpi,0,0)
    backdrop(ctx,w,h,project,zoomLevel)
    const fingerprint = JSON.stringify([state.piles.map(p => [p.id,p.material,p.stock,p.capacity,p.enabled,p.warning]),
      state.piles.some(p => p.id === state.selected) ? state.selected : ''])
    if (fingerprint !== lastScene) {
      scene = yard(state.piles, state.selected)
      lastScene = fingerprint
    }
    const ratio = min(quality ? 2.2 : 1, sqrt(3000000 / (w * h)))
    const width = ceil(w * ratio), height = ceil(h * ratio)
    if (!frame || frame.width !== width || frame.height !== height) {
      layer.width = width; layer.height = height
      const image = buffer.createImageData(width,height)
      frame = { width,height,image, pixels:new Uint32Array(image.data.buffer),
        depth:new Float32Array(width * height), ids:new Uint8Array(width * height) }
    }
    frame.pixels.fill(0); frame.depth.fill(-1e5); frame.ids.fill(0)
    const camera = { c,s,a,b,scale:scale * ratio,ox:ox * ratio,oy:oy * ratio }
    raster(scene,camera,frame)
    if (quality) shadow(camera,frame,state.cranes)
    const machines = model()
    state.cranes.forEach((crane,i) => machine(machines,crane,i))
    raster(machines,camera,frame)
    buffer.putImageData(frame.image,0,0)
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(layer,0,0,w,h)
    markersHit = markers(ctx,w,room,state,project,scene.peaks,viewName,angle,scale)
    if (hover) showTip(hover)
  }
  const invalidate = (fast = false) => {
    if (disposed) return
    if (fast) {
      quality = false; clearTimeout(cancelQuality)
      cancelQuality = setTimeout(() => {quality = true; invalidate()}, 140)
    }
    if (!frameId) frameId = requestAnimationFrame(render)
  }
  const resize = new ResizeObserver(() => invalidate())
  resize.observe(container)
  function view(name = 'home') {
    viewName = name
    ;[angle,elevation] = ({home:[.34,.595],top:[0,PI/2],side:[.13,.29],camera:[.88,.31]})[name] || [.34,.595]
    zoomLevel = 1; panX = panY = 0; target = ''
    invalidate()
  }
  function zoom(factor, px = 0, py = 0) {
    const next = clamp(zoomLevel * factor,.52,5)
    panX = px - (px - panX) * next / zoomLevel
    panY = py - (py - panY) * next / zoomLevel
    zoomLevel = next; invalidate(!!(px || py))
  }
  function hit(e) {
    if (!frame) return ''
    const rect = canvas.getBoundingClientRect()
    const x = e.clientX - rect.left, y = e.clientY - rect.top
    for (const t of markersHit)
      if (x >= t.x && y >= t.y && x <= t.x + t.width && y <= t.y + t.height) return t.id
    const index = frame.ids[floor(y / rect.height * frame.height) * frame.width + floor(x / rect.width * frame.width)]
    return (index >= 10 ? state.cranes[index - 10] : state.piles[index - 1])?.id || ''
  }
  canvas.onwheel = e => {
    e.preventDefault()
    const bounds = canvas.getBoundingClientRect()
    zoom(Math.exp(clamp(-e.deltaY * .0015,-.45,.45)), e.clientX - bounds.left - bounds.width / 2,
      e.clientY - bounds.top - bounds.height / 2 + (monitor ? 0 : 18))
  }
  canvas.oncontextmenu = e => e.preventDefault()
  canvas.onpointerleave = () => showTip(null)
  canvas.onpointerdown = e => {
    showTip(null)
    e.preventDefault(); canvas.setPointerCapture(e.pointerId)
    pointers.set(e.pointerId,{x:e.clientX,y:e.clientY,pan:e.shiftKey || e.button !== 0,startX:e.clientX,startY:e.clientY})
    drag = pointers.size > 1; canvas.style.cursor = 'grabbing'
  }
  canvas.onpointermove = e => {
    const p = pointers.get(e.pointerId)
    if (!p) { showTip(e); return }
    const dx = e.clientX - p.x, dy = e.clientY - p.y
    if (!drag && abs(e.clientX - p.startX) + abs(e.clientY - p.startY) < 4) return
    drag = true
    if (pointers.size >= 2) {
      const q = Array.from(pointers.values()).find(o => o !== p)
      const before = hypot(q.x - p.x,q.y - p.y), after = hypot(q.x - e.clientX,q.y - e.clientY)
      if (before > 1 && after > 1) zoom(after / before)
      panX += dx * .5; panY += dy * .5
    } else if (p.pan || e.shiftKey) {
      panX += dx; panY += dy
    } else {
      angle += dx * .007; elevation = clamp(elevation + dy * .006,.11,PI / 2)
    }
    p.x = e.clientX; p.y = e.clientY; invalidate(true)
  }
  canvas.onpointerup = e => {
    if (!pointers.has(e.pointerId)) return
    pointers.delete(e.pointerId)
    if (state.interactive && !drag && e.button === 0) {
      const id = hit(e)
      if (id) { state.selected = id; onSelect(id); invalidate() }
    }
    canvas.style.cursor = 'grab'
  }
  canvas.onlostpointercapture = canvas.onpointercancel = e => pointers.delete(e.pointerId)
  invalidate()
  return {
    update(data) { Object.assign(state,data); invalidate() },
    view, zoom,
    focus(id) {
      if (!id) { view('home'); return }
      state.selected = target = id
      if (viewName === 'camera') viewName = 'home'
      panX = panY = 0; zoomLevel = state.piles.some(p => p.id === id) ? 2.26 : 1.78
      invalidate()
    },
    destroy() {
      disposed = true; resize.disconnect(); clearTimeout(cancelQuality); cancelAnimationFrame(frameId)
      canvas.remove(); tip.remove(); container.style.position = previousPosition
      pointers.clear(); hover = frame = scene = null; layer.width = layer.height = 0
    }
  }
}
