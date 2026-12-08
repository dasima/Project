'use strict';

const root = document.getElementById('exam-recording-demo');
const find = (selector) => root.querySelector(selector);
const all = (selector) => [...root.querySelectorAll(selector)];
const field = (name) => find('[data-' + name + ']');
const action = (name) => find('[data-action="' + name + '"]');
const fill = (name, value) => { field(name).textContent = value; };

const cameras = [
  { code: 'CAM 01', name: '工位全景', short: '全景', eye: [-3.25, 2.75, 4.35], target: [0, 1.11, -0.57], lens: 1.8 },
  { code: 'CAM 02', name: '操作特写', short: '特写', eye: [3.2, 2.62, 2.05], target: [0, 1.21, -0.62], lens: 1.85 },
  { code: 'CAM 03', name: '台面俯视', short: '俯视', eye: [0.02, 5.05, 1.98], target: [0, 1.05, -0.71], lens: 1.9 }
];
const scenes = new Map(all('[data-scene]').map((canvas) => [canvas.dataset.scene, canvas]));
const add = (a, b) => a.map((n, i) => n + b[i]);
const sub = (a, b) => a.map((n, i) => n - b[i]);
const scale = (a, n) => a.map((value) => value * n);
const dot = (a, b) => a.reduce((result, n, i) => result + n * b[i], 0);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => scale(a, 1 / Math.hypot(...a));
const lamp = unit([-0.4, 1, 0.62]);
const pigment = (rgb, light) => 'rgb(' + rgb.map((n) => Math.min(255, Math.round(n * light))).join(',') + ')';
const noise = document.createElement('canvas');
noise.width = noise.height = 128;
const noiseContext = noise.getContext('2d');
const grain = noiseContext.createImageData(128, 128);
let seed = 87532;
for (let pos = 0; pos < grain.data.length; pos += 4) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  const white = seed >>> 31 ? 255 : 0;
  grain.data.set([white, white, white, (seed >>> 20) % 26], pos);
}
noiseContext.putImageData(grain, 0, 0);

function paintScene(name, angle, elapsed, stageIndex, station) {
  const canvas = scenes.get(name);
  const key = [angle, elapsed, stageIndex, station].join(':');
  if (canvas.dataset.frame === key) return;
  canvas.dataset.frame = key;
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  const { eye, target, lens } = cameras[angle];
  const forward = unit(sub(target, eye));
  const right = unit(cross(forward, [0, 1, 0]));
  const up = cross(right, forward);
  const focal = Math.min(width * .95, height * lens);
  const projected = (world) => {
    const rel = sub(world, eye);
    const depth = Math.max(.06, dot(rel, forward));
    return [width / 2 + dot(rel, right) * focal / depth, height / 2 - dot(rel, up) * focal / depth];
  };
  const average = (vertices) => scale(vertices.reduce(add, [0, 0, 0]), 1 / vertices.length);
  const items = [];
  let layer = 0;
  function face(vertices, color, normal, light = 1) {
    const midpoint = average(vertices);
    if (normal && dot(normal, sub(eye, midpoint)) <= 0) return;
    const shade = normal ? .61 + .37 * Math.max(0, dot(normal, lamp)) : 1;
    items.push({ vertices, color: pigment(color, shade * light), depth: dot(sub(midpoint, eye), forward), layer });
  }
  function line(vertices, color, size) {
    items.push({ vertices, color, size, depth: dot(sub(average(vertices), eye), forward) - .04, layer });
  }
  function box(x, y, z, w, h, d, color) {
    const [l, r, b, t, k, f] = [x - w / 2, x + w / 2, y - h / 2, y + h / 2, z - d / 2, z + d / 2];
    face([[l,t,k],[r,t,k],[r,t,f],[l,t,f]], color, [0,1,0]);
    face([[l,b,k],[r,b,k],[r,b,f],[l,b,f]], color, [0,-1,0]);
    face([[l,b,f],[r,b,f],[r,t,f],[l,t,f]], color, [0,0,1]);
    face([[l,b,k],[r,b,k],[r,t,k],[l,t,k]], color, [0,0,-1]);
    face([[r,b,k],[r,b,f],[r,t,f],[r,t,k]], color, [1,0,0]);
    face([[l,b,k],[l,b,f],[l,t,f],[l,t,k]], color, [-1,0,0]);
  }
  function ellipsoid(center, radii, color, tilt = 0) {
    const division = 8;
    const rows = 6;
    const flatten = (pitch, azimuth) => {
      const y = Math.sin(pitch) * radii[1];
      const z = Math.cos(pitch) * Math.sin(azimuth) * radii[2];
      return [
        center[0] + Math.cos(pitch) * Math.cos(azimuth) * radii[0],
        center[1] + Math.cos(tilt) * y - Math.sin(tilt) * z,
        center[2] + Math.sin(tilt) * y + Math.cos(tilt) * z
      ];
    };
    for (let row = 0; row < rows; row++) {
      const lo = Math.PI * (row / rows - .5);
      const hi = Math.PI * ((row + 1) / rows - .5);
      for (let step = 0; step < division; step++) {
        const first = 2 * Math.PI * step / division;
        const next = 2 * Math.PI * (step + 1) / division;
        const mid = flatten((lo + hi) / 2, (first + next) / 2);
        const normal = unit(sub(mid, center).map((value, index) => value / radii[index] ** 1.6));
        face([flatten(lo, first), flatten(lo, next), flatten(hi, next), flatten(hi, first)], color, normal);
      }
    }
  }
  function limb(from, to, widthFrom, widthTo, color) {
    const axis = unit(sub(to, from));
    const side = unit(cross(axis, Math.abs(axis[1]) > .9 ? [0, 0, 1] : [0, 1, 0]));
    const perpendicular = cross(side, axis);
    const ring = (point, radius, angle) => add(point, add(scale(side, radius * Math.cos(angle)), scale(perpendicular, radius * Math.sin(angle))));
    for (let step = 0; step < 8; step++) {
      const first = step * Math.PI / 4;
      const next = (step + 1) * Math.PI / 4;
      const normal = sub(ring(from, 1, (first + next) / 2), from);
      face([ring(from,widthFrom,first), ring(from,widthFrom,next), ring(to,widthTo,next), ring(to,widthTo,first)], color, normal);
    }
  }
  function label(value, x, y, z, color, size) {
    items.push({ value, vertices: [[x,y,z]], color, size, depth: dot(sub([x,y,z], eye), forward) - .1, layer });
  }
  const floor = [117, 135, 125];
  const wall = [161, 176, 161];
  const steel = [89, 110, 101];
  const top = [162, 168, 139];
  const wood = [122, 110, 86];
  const navy = [40, 69, 79];
  const trousers = [48, 62, 65];
  const skin = [179, 136, 103];

  ctx.fillStyle = '#43564c';
  ctx.fillRect(0, 0, width, height);
  face([[-8,0,-3.7],[8,0,-3.7],[8,0,5.6],[-8,0,5.6]], floor, null, .91);
  face([[-8,0,-3.7],[8,0,-3.7],[8,4,-3.7],[-8,4,-3.7]], wall, null);
  layer = 1;
  for (let x = -8; x <= 8; x++) line([[x,.003,-3.68],[x,.003,5.6]], '#677c70', 1);
  for (let z = -3; z <= 5; z++) line([[-8,.003,z],[8,.003,z]], '#708276', 1);
  box(0,.15,-3.62,16,.28,.12,[96,115,102]);
  box(0,2.78,-3.56,15,.09,.11,[112,127,115]);
  for (const x of [-5.15,-2.7,-.25,2.2,4.65]) {
    box(x,2.34,-3.56,2.12,.99,.12,[87,109,103]);
    for (const offset of [-.51,.51]) {
      box(x+offset,2.34,-3.48,.94,.85,.028,[187,206,194]);
      box(x+offset,2.60,-3.46,.91,.17,.019,[212,224,205]);
      box(x+offset,2.11,-3.45,.91,.22,.018,[155,178,168]);
      box(x+offset,2.37,-3.44,.94,.025,.032,[138,159,148]);
    }
    box(x,1.83,-3.46,2.18,.06,.17,[130,148,135]);
  }
  for (const x of [-3.75, 3.35]) {
    box(x,1.12,-2.77,1.68,.042,.83,top);
    box(x,.55,-3.0,1.52,1.05,.45,steel);
    box(x,1.43,-3.12,1.31,.61,.18,[120,144,123]);
    box(x,1.36,-3.01,1.02,.07,.036,[75,100,88]);
    for (const offset of [-.37, 0, .37]) box(x+offset,1.49,-2.99,.17,.18,.06,[166,177,153]);
  }

  layer = 2;
  face([[-1.97,.01,-1.92],[1.81,.01,-1.92],[2.1,.01,.25],[-1.9,.01,.53]],[70,91,80],null);
  face([[-.35,.02,.30],[.78,.02,.29],[.98,.02,1.3],[-.07,.02,1.39]],[67,83,76],null);
  layer = 3;
  for (const x of [-1.56, 1.55]) {
    for (const z of [-1.55, -.02]) box(x,.46,z,.09,.88,.09,steel);
  }
  box(0,.30,-1.56,3.19,.09,.12,steel);
  box(0,.91,-.80,3.46,.12,1.84,top);
  box(0,.857,.127,3.46,.057,.018,wood);
  box(-1.27,.68,-.15,.55,.27,.51,steel);
  box(-1.27,.68,.112,.19,.036,.031,[130,145,131]);
  box(0,1.428,-1.50,3.12,1.03,.11,[113,134,115]);
  box(0,1.91,-1.48,3.14,.08,.14,[115,132,110]);
  box(.25,1.46,-1.412,2.50,.72,.04,[150,161,137]);
  box(.25,1.65,-1.38,2.38,.049,.03,[84,107,94]);
  box(.22,1.285,-1.377,2.31,.041,.028,[81,103,91]);
  for (let col = 0; col < 8; col++) {
    const x = -1.13 + col * .31;
    for (const y of [1.16,1.183,1.748,1.775]) box(x,y,-1.383,.014,.013,.012,[66,88,79]);
  }
  for (const item of [[-.97,.21,1.57],[-.59,.19,1.60],[-.22,.29,1.56],[.21,.22,1.60],[.52,.17,1.59],[.83,.24,1.57],[1.16,.18,1.62]]) {
    const [x,w,y] = item;
    box(x,y,-1.33,w,.25,.17,[189,192,162]);
    box(x,y+.043,-1.239,w*.57,.062,.03,[55,76,68]);
    box(x,y-.048,-1.235,w*.54,.021,.024,[139,151,133]);
    for (const offset of [-.052,.049]) box(x+offset,y+.106,-1.217,.024,.015,.025,[47,61,55]);
  }
  box(-1.24,1.362,-1.303,.26,.33,.12,[70,91,78]);
  label(station, -1.35,1.41,-1.231, '#edeee2', 16);
  for (const [x, color] of [[.43,[181,84,65]],[.67,[166,147,75]],[.91,[89,150,104]],[1.14,[68,114,95]]]) {
    box(x,1.292,-1.32,.15,.12,.125,[59,81,70]);
    box(x,1.292,-1.244,.079,.064,.039,color);
  }
  const wiring = ['#a76b49','#d3a666','#49665f','#6a8992','#92624e','#b49b69'];
  for (let circuit = 0; circuit < 7; circuit++) {
    const x = -.78 + circuit * .197;
    const y = 1.105 + .043 * (circuit % 3);
    line([[x,1.48,-1.215],[x,1.34,-1.215],[x+.038,y,-1.204],[x+.201,y,-1.204],[x+.236,1.26,-1.204]], wiring[circuit % wiring.length], 1.6);
  }
  const mat = [67,102,90];
  box(.42,.978,-.59,1.46,.016,.82,mat);
  box(-.86,.982,-.47,.61,.022,.43,[215,220,193]);
  box(-.87,1.00,-.49,.50,.015,.36,[178,191,169]);
  for (let pos = 0; pos < 6; pos++) line([[-1.07,1.013,-.61+pos*.045],[-.73,1.013,-.61+pos*.045]], '#91a495', 1);
  box(1.31,1.013,-.58,.34,.095,.48,[160,124,69]);
  box(1.31,1.066,-.58,.27,.016,.40,[62,75,66]);
  box(1.31,1.078,-.66,.17,.013,.12,[156,179,151]);
  box(1.31,1.081,-.53,.077,.011,.083,[103,119,107]);
  for (const [x,z,w,c] of [[-.23,-.25,.26,[171,112,63]],[.71,-.27,.28,[163,99,67]],[.94,-.35,.30,[136,146,135]]]) {
    box(x,1.005,z,w,.042,.054,c);
    box(x-w/2-.08,1.005,z,.15,.018,.021,[141,158,148]);
  }
  for (let index = 0; index < 3; index++) {
    const x = -.35 + index * .11;
    line([[x,.998,-.97],[x+.24,.998,-.83],[x+.21,.998,-.66],[x+.06,.998,-.61],[x-.02,.998,-.72]], wiring[index], 2);
  }

  const movement = Math.sin(elapsed * .73 + stageIndex) * .07;
  const leftHand = [-.15 + movement, .99 + .035 * stageIndex + movement / 4, -.60 - movement];
  const rightHand = [.49 + movement / 2, 1.00 + .052 * stageIndex, -.69 + movement];
  for (const x of [-.025,.32]) {
    limb([x,.88,.55],[x+.04,.48,.61],.117,.083,trousers);
    limb([x+.04,.48,.61],[x+.01,.14,.70],.082,.060,trousers);
    ellipsoid([x+.01,.097,.63],[.079,.073,.156],[37,48,48]);
  }
  ellipsoid([.14,.89,.47],[.246,.17,.152],trousers,-.19);
  ellipsoid([.14,1.18,.36],[.275,.342,.177],navy,-.31);
  ellipsoid([.13,1.38,.28],[.313,.184,.160],[48,81,91],-.27);
  line([[-.10,1.38,.427],[.133,1.35,.454],[.36,1.39,.424]], '#63858b', 1.2);
  const shoulders = [[-.139,1.41,.265],[.403,1.38,.255]];
  const elbows = [[-.227,1.097,.047],[.547,1.104,-.015]];
  [leftHand,rightHand].forEach((hand,index) => {
    const elbow = elbows[index];
    const cuff = add(scale(elbow,.18),scale(hand,.82));
    limb(shoulders[index],elbow,.109,.087,navy);
    ellipsoid(elbow,[.087,.089,.086],navy);
    limb(elbow,cuff,.085,.058,[46,79,91]);
    limb(cuff,hand,.054,.039,skin);
    ellipsoid(hand,[.061,.036,.078],skin,-.12);
  });
  ellipsoid([.15,1.49,.085],[.083,.104,.074],skin,-.45);
  ellipsoid([.145,1.602,.036],[.132,.156,.118],skin,-.40);
  ellipsoid([.15,1.657,.055],[.143,.117,.126],[39,47,43],-.39);
  ellipsoid([.266,1.579,.021],[.026,.043,.027],skin);
  ellipsoid([.025,1.577,.03],[.022,.042,.025],skin);

  items.sort((a, b) => a.layer - b.layer || b.depth - a.depth).forEach((item) => {
    const points = item.vertices.map(projected);
    const [[x,y]] = points;
    if (item.value) {
      ctx.font = '700 ' + item.size + 'px monospace';
      ctx.fillStyle = item.color;
      ctx.fillText(item.value,x,y);
      return;
    }
    ctx.beginPath();
    ctx.moveTo(x, y);
    points.slice(1).forEach(([px,py]) => ctx.lineTo(px,py));
    if (item.size) {
      ctx.lineWidth = item.size;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.strokeStyle = item.color;
      ctx.stroke();
      return;
    }
    ctx.closePath();
    ctx.fillStyle = item.color;
    ctx.fill();
    ctx.lineWidth = .54;
    ctx.strokeStyle = item.color;
    ctx.stroke();
  });
  const vignette = ctx.createRadialGradient(width / 2, height * .46, height * .27, width / 2, height * .46, width * .62);
  vignette.addColorStop(0, '#c2c9a600');
  vignette.addColorStop(.65, '#202e280b');
  vignette.addColorStop(1, '#10251d86');
  ctx.fillStyle = vignette;
  ctx.fillRect(0,0,width,height);
  ctx.fillStyle = ctx.createPattern(noise, 'repeat');
  ctx.fillRect(0,0,width,height);
}

const stages = [
  { name: '设备检查', duration: 180 },
  { name: '元件安装', duration: 300 },
  { name: '线路接线', duration: 480 },
  { name: '通电检测', duration: 240 }
];
const sessions = [
  { id: 'am', name: '上午场', time: '09:00', start: 9 * 3600 },
  { id: 'pm', name: '下午场', time: '14:00', start: 14 * 3600 }
];
const candidates = [
  { id: 'K038', name: '林嘉怡', session: 'am', station: '03' },
  { id: 'K039', name: '周宇航', session: 'am', station: '04' },
  { id: 'K076', name: '陈雨桐', session: 'pm', station: '01' },
  { id: 'K077', name: '许明远', session: 'pm', station: '02' }
];
const sessionById = new Map(sessions.map((session) => [session.id, session]));
const candidateById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
const states = {
  ready: { label: '待开始', video: '待录制', action: '开始录制', icon: 'play' },
  recording: { label: '录制中', video: '录制中', action: '暂停录制', icon: 'pause' },
  paused: { label: '已暂停', video: '录制暂停', action: '继续录制', icon: 'play' },
  archived: { label: '已归档', video: '预览中', action: '查看档案', icon: 'archive' }
};
const newRun = () => ({ status: 'ready', mode: 'manual', elapsed: 0, step: 0, start: 0, clips: [] });
const seedRuns = {
  K038: { status: 'paused', mode: 'manual', elapsed: 758, step: 2, start: 480, clips: [
    { stage: 0, start: 0, end: 180, source: '手动切分' },
    { stage: 1, start: 180, end: 480, source: '手动切分' }
  ] },
  K076: { status: 'archived', mode: 'auto', elapsed: 1200, step: 4, start: 1200, clips: stages.map((stage, index) => {
    const start = stages.slice(0,index).reduce((sum, item) => sum + item.duration, 0);
    return { stage: index, start, end: start + stage.duration, source: '自动切分' };
  }) }
};
let runs = Object.fromEntries(candidates.map(({ id }) => [id, newRun()]));
Object.assign(runs, seedRuns);
let selectedSession = 'am';
let selectedCandidate = 'K038';
let focus = 0;
let page = 'studio';
let selectedRecord = null;
let reviewFocus = 0;
let reviewPosition = 0;
let playing = false;
const filter = { session: '', candidate: '', stage: '' };
const run = () => runs[selectedCandidate];
const candidate = () => candidateById.get(selectedCandidate);
const pad = (n) => String(n).padStart(2,'0');
const clock = (seconds) => [Math.floor(seconds / 3600), Math.floor(seconds % 3600 / 60), seconds % 60].map(pad).join(':');
const timecode = (seconds) => {
  const [hours, minutes, rest] = clock(seconds).split(':');
  return hours === '00' ? minutes + ':' + rest : hours + ':' + minutes + ':' + rest;
};
const oneDate = '2026-12-08 ';
const storageKey = 'exam-recording-demo:v1';
const announce = (text) => fill('announcement', text);

function optionList(control, options, value) {
  control.replaceChildren(...options.map(([key,text]) => new Option(text,key)));
  control.value = value;
}

function selectScope() {
  optionList(field('session'), sessions.map((session) => [session.id, session.name + ' · ' + session.time]), selectedSession);
  optionList(field('candidate'), candidates.filter((item) => item.session === selectedSession).map((item) => [item.id,item.name + ' · ' + item.id]), selectedCandidate);
}

function updateMonitor() {
  const current = run();
  const person = candidate();
  const activeCamera = cameras[focus];
  fill('main-code', activeCamera.code);
  fill('main-name', activeCamera.name);
  fill('main-time', oneDate + clock(sessionById.get(selectedSession).start + current.elapsed));
  field('camera-status').dataset.state = current.status;
  fill('camera-status', states[current.status].video);
  paintScene('main', focus, current.elapsed, current.step, person.station);
  const spareCameras = cameras.map((camera,index) => ({ ...camera,index })).filter(({ index }) => index !== focus);
  all('[data-focus]').forEach((button,index) => {
    const spare = spareCameras[index];
    button.dataset.focus = spare.index;
    button.querySelector('.camera-code').textContent = spare.code;
    button.querySelector('.camera-name').textContent = spare.name;
    button.setAttribute('aria-label','切换主画面至' + spare.name + ' ' + spare.code);
    paintScene('thumb' + index, spare.index, current.elapsed, current.step, person.station);
  });
  if (field('enlarge-dialog').open) paintScene('enlarge', focus, current.elapsed, current.step, person.station);
}

let stepSignature = '';
function updateControls() {
  const current = run();
  const { status, mode, step, elapsed, start } = current;
  const info = states[status];
  const session = sessionById.get(selectedSession);
  fill('context','电气控制线路安装 · ' + session.name + ' · ' + candidate().station + ' 号工位');
  field('state-tag').dataset.state = status;
  fill('state-tag', info.label);
  const primary = action('primary');
  if (primary.dataset.icon !== info.icon) {
    primary.innerHTML = '<i data-icon="' + info.icon + '" aria-hidden="true"></i><span></span>';
    primary.dataset.icon = info.icon;
  }
  primary.querySelector('span').textContent = info.action;
  const disabled = status === 'recording';
  field('session').disabled = disabled;
  field('candidate').disabled = disabled;
  all('[data-mode]').forEach((button) => {
    button.setAttribute('aria-pressed', button.dataset.mode === mode);
    button.disabled = disabled || status === 'archived';
  });
  fill('mode-rule', mode === 'auto' ? '各环节达到预设录制时长时自动切分。' : '工作人员切换操作环节。');
  action('finish').disabled = status === 'ready' || status === 'archived';
  const advance = action('advance');
  advance.hidden = status === 'archived';
  advance.disabled = status !== 'recording' || (mode === 'manual' && (elapsed === start || step === stages.length - 1));
  advance.querySelector('span').textContent = mode === 'manual' ? '切换到下一环节' : '演示推进至自动切点';
  const finished = (index) => current.clips.some((clip) => clip.stage === index);
  const summary = status === 'archived' ? '已录制 ' + current.clips.length + ' / ' + stages.length + ' 环节' : '第 ' + (step + 1) + ' / ' + stages.length + ' 环节';
  fill('workflow-progress', summary);
  const signature = [selectedCandidate, status, mode, step, current.clips.length].join(':');
  if (stepSignature !== signature) {
    stepSignature = signature;
    field('steps').innerHTML = stages.map((stage, index) => {
      const isCurrent = index === step && status !== 'archived';
      const isDone = finished(index);
      const meta = mode === 'auto' ? stage.duration / 60 + ' 分钟' : isDone ? '已分段' : isCurrent ? (status === 'ready' ? '待开始' : '当前环节') : '待录制';
      return '<li class="step" data-step="' + (isCurrent ? 'current' : isDone ? 'done' : 'next') + '"' + (isCurrent ? ' aria-current="step"' : '') + '><span class="step-mark" aria-hidden="true">' + (isDone ? '✓' : pad(index + 1)) + '</span><span class="step-name">' + stage.name + '</span><span class="step-meta">' + meta + '</span></li>';
    }).join('');
  }
}

function updateTimeline() {
  const { elapsed, clips, step, start, status } = run();
  fill('total', clock(elapsed));
  const axis = Math.max(1200, Math.ceil(elapsed / 300) * 300);
  const active = status !== 'archived' && elapsed > start;
  const segments = active ? [...clips, { stage: step, start, end: elapsed, current: true }] : clips;
  const ticks = Array.from({ length: 5 }, (_,index) => '<span>' + timecode(index * axis / 4) + '</span>').join('');
  const bars = segments.map((part) => {
    const width = (part.end - part.start) / axis * 100;
    const left = part.start / axis * 100;
    return '<span class="clip' + (part.current ? ' live' : '') + '" style="left:' + left + '%;width:' + width + '%">' + (width >= 12 ? stages[part.stage].name : '') + '</span>';
  }).join('');
  const description = segments.map((part) => stages[part.stage].name + ' ' + timecode(part.start) + ' 至 ' + timecode(part.end)).join('，');
  field('timeline').innerHTML = '<div class="plot-row" aria-hidden="true"><span></span><span class="ticks">' + ticks + '</span></div>' +
    cameras.map((camera) => '<div class="plot-row"><span>' + camera.code + ' · ' + camera.short + '</span><div class="track" role="img" aria-label="' + (description || '暂无录像') + '">' + bars + '</div></div>').join('');
}

function updateStudio() {
  updateControls();
  updateTimeline();
  if (page === 'studio') updateMonitor();
}

function listRecords() {
  return candidates.flatMap((item) => runs[item.id].clips.map((clip) => ({
    ...clip, id: item.id + '-' + clip.stage, candidate: item, session: sessionById.get(item.session)
  })));
}

function updateArchiveFilters() {
  optionList(find('[data-filter=session]'), [['','全部场次'], ...sessions.map(({ id,name,time }) => [id, name + ' · ' + time])], filter.session);
  optionList(find('[data-filter=candidate]'), [['','全部考生'], ...candidates.filter((item) => !filter.session || item.session === filter.session)
    .map(({ id,name }) => [id,name + ' · ' + id])], filter.candidate);
  optionList(find('[data-filter=stage]'), [['','全部环节'], ...stages.map(({ name },index) => [index,name])], filter.stage);
}

function updateArchive() {
  const records = listRecords().filter((item) =>
    (!filter.session || item.session.id === filter.session) &&
    (!filter.candidate || item.candidate.id === filter.candidate) &&
    (!filter.stage || String(item.stage) === filter.stage));
  if (selectedRecord && !records.some((item) => item.id === selectedRecord.id)) {
    selectedRecord = null;
    playing = false;
  }
  fill('record-count', '共 ' + records.length + ' 个片段');
  field('records').innerHTML = records.map((item) => {
    const { id, candidate: person, session, start, end, stage, source } = item;
    return '<div class="record-grid record-row" data-selected="' + (selectedRecord?.id === id) + '">' +
      '<span><strong>' + stages[stage].name + '</strong><small>' + source + '</small></span>' +
      '<span class="record-session">' + session.name + '</span><span>' + person.name + '<small>' + person.id + '</small></span>' +
      '<span class="duration">' + clock(end - start) + '</span><span class="record-camera">3 机位</span>' +
      '<button class="action" type="button" data-record="' + id + '" aria-label="回放' + person.name + '的' + stages[stage].name + '">回放</button></div>';
  }).join('') || '<p class="empty">当前筛选条件下暂无录像片段。</p>';
  field('review').hidden = !selectedRecord;
  if (selectedRecord) updateReview();
}

function updateReview() {
  if (!selectedRecord) return;
  const { candidate: person, session, start, end, stage } = selectedRecord;
  const duration = end - start;
  const camera = cameras[reviewFocus];
  fill('review-title', person.name + ' · ' + stages[stage].name);
  fill('review-code', camera.code);
  fill('review-camera', camera.name);
  fill('review-timestamp', oneDate + clock(session.start + start + reviewPosition));
  fill('review-time', timecode(reviewPosition) + ' / ' + timecode(duration));
  const range = field('review-range');
  range.max = duration;
  range.value = reviewPosition;
  range.setAttribute('aria-valuetext',timecode(reviewPosition) + ' / ' + timecode(duration));
  action('playback').textContent = playing ? '暂停' : '播放';
  all('[data-review-focus]').forEach((button) => button.setAttribute('aria-pressed', Number(button.dataset.reviewFocus) === reviewFocus));
  if (page === 'archive') paintScene('review', reviewFocus, start + reviewPosition, stage, person.station);
}

function changePage(next) {
  page = next;
  if (page !== 'archive') playing = false;
  all('[data-page]').forEach((button) => button.setAttribute('aria-pressed', button.dataset.page === page));
  all('[data-view]').forEach((section) => { section.hidden = section.dataset.view !== page; });
  if (page === 'archive') {
    updateArchiveFilters();
    updateArchive();
  } else updateStudio();
}

function save() {
  const snapshot = {
    version: 1, selectedSession, selectedCandidate, focus, page, filter,
    runs: Object.fromEntries(Object.entries(runs).map(([id,item]) => [id, {
      ...item, status: item.status === 'recording' ? 'paused' : item.status
    }]))
  };
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(snapshot));
  } catch {
    // The demo can run with browser storage disabled.
  }
}

function restore(snapshot) {
  const person = candidateById.get(snapshot?.selectedCandidate);
  if (snapshot?.version !== 1 || !person || person.session !== snapshot.selectedSession) return false;
  if (!candidates.every(({ id }) => Object.hasOwn(states, snapshot.runs?.[id]?.status) && Array.isArray(snapshot.runs[id].clips))) return false;
  runs = snapshot.runs;
  selectedSession = person.session;
  selectedCandidate = person.id;
  focus = cameras[snapshot.focus] ? snapshot.focus : 0;
  Object.assign(filter, snapshot.filter);
  page = snapshot.page === 'archive' ? 'archive' : 'studio';
  return true;
}

function closeStage(current, source) {
  if (current.elapsed > current.start) current.clips.push({ stage: current.step, start: current.start, end: current.elapsed, source });
  current.start = current.elapsed;
}

function advanceAuto(current, seconds) {
  const goal = current.elapsed + seconds;
  while (current.status === 'recording' && current.mode === 'auto') {
    const boundary = Math.max(current.elapsed, current.start + stages[current.step].duration);
    if (goal < boundary) break;
    current.elapsed = boundary;
    closeStage(current, '自动切分');
    current.step += 1;
    if (current.step === stages.length) {
      current.status = 'archived';
      announce('流程结束，三个机位的录像已归档。');
    } else announce('已自动切分，进入' + stages[current.step].name);
    save();
  }
  if (current.status === 'recording') current.elapsed = goal;
}

root.addEventListener('change', (event) => {
  const control = event.target;
  if (control.matches('[data-session]')) {
    selectedSession = control.value;
    selectedCandidate = candidates.find((item) => item.session === selectedSession).id;
    selectScope();
    updateStudio();
  } else if (control.matches('[data-candidate]')) {
    selectedCandidate = control.value;
    updateStudio();
  } else if (control.matches('[data-filter]')) {
    filter[control.dataset.filter] = control.value;
    if (filter.session && candidateById.get(filter.candidate)?.session !== filter.session) filter.candidate = '';
    updateArchiveFilters();
    updateArchive();
  } else return;
  save();
});

root.addEventListener('input', (event) => {
  if (!event.target.matches('[data-review-range]')) return;
  reviewPosition = Number(event.target.value);
  updateReview();
});

const operations = {
  primary() {
    const current = run();
    if (current.status === 'archived') {
      filter.session = selectedSession;
      filter.candidate = selectedCandidate;
      filter.stage = '';
      changePage('archive');
    } else if (current.status === 'recording') {
      current.status = 'paused';
      announce('三个机位已暂停录制。');
    } else {
      current.status = 'recording';
      advanceAuto(current, 0);
      if (current.status === 'recording') announce('三个机位正在录制。');
    }
  },
  finish() {
    fill('finish-copy', '将归档 ' + candidate().name + ' 在' + sessionById.get(selectedSession).name + '已录制的机位片段。');
    field('finish-dialog').showModal();
  },
  'cancel-finish'() { field('finish-dialog').close(); },
  'confirm-finish'() {
    const current = run();
    if (current.status === 'recording' || current.status === 'paused') {
      closeStage(current, '结束归档');
      current.status = 'archived';
      announce('录制已结束，片段已归档。');
    }
    field('finish-dialog').close();
  },
  advance() {
    const current = run();
    if (current.status !== 'recording') return;
    if (current.mode === 'auto') {
      advanceAuto(current, Math.max(0, current.start + stages[current.step].duration - current.elapsed));
    } else {
      closeStage(current, '手动切分');
      current.step += 1;
      announce('已手动切分，进入' + stages[current.step].name);
    }
  },
  enlarge() {
    find('#exam-enlarge-title').textContent = cameras[focus].code + ' · ' + cameras[focus].name;
    field('enlarge-dialog').showModal();
  },
  'close-enlarge'() { field('enlarge-dialog').close(); },
  playback() {
    if (!selectedRecord) return;
    if (!playing && reviewPosition === selectedRecord.end - selectedRecord.start) reviewPosition = 0;
    playing = !playing;
    updateReview();
  },
  'close-review'() {
    const prior = selectedRecord?.id;
    selectedRecord = null;
    playing = false;
    updateArchive();
    find('[data-record="' + prior + '"]')?.focus();
  }
};

root.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button || button.disabled) return;
  const { page: next, mode, focus: angle, action: command, record, reviewFocus: reviewAngle } = button.dataset;
  if (next) changePage(next);
  else if (mode) run().mode = mode;
  else if (angle !== undefined) focus = Number(angle);
  else if (command) operations[command]();
  else if (record) {
    selectedRecord = listRecords().find((item) => item.id === record);
    reviewPosition = 0;
    reviewFocus = 0;
    playing = false;
    updateArchive();
    action('playback').focus();
  } else if (reviewAngle !== undefined) {
    reviewFocus = Number(reviewAngle);
    updateReview();
  } else return;
  if (page === 'studio') updateStudio();
  save();
});

try {
  restore(JSON.parse(sessionStorage.getItem(storageKey)));
} catch {
  // An unreadable snapshot leaves the example data in place.
}
selectScope();
changePage(page);
const timer = setInterval(() => {
  if (!root.isConnected) { clearInterval(timer); return; }
  const current = run();
  if (current.status === 'recording') {
    const clipCount = current.clips.length;
    advanceAuto(current, 1);
    if (page === 'studio') updateStudio();
    else if (current.clips.length !== clipCount) updateArchive();
  }
  if (playing && selectedRecord) {
    reviewPosition += 1;
    if (reviewPosition >= selectedRecord.end - selectedRecord.start) playing = false;
    updateReview();
  }
}, 1000);
