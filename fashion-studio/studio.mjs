import { anchors, defaults, drawScene, figures, garmentStyles, interpolatePose, isMesh, makeScene, materials, poses, poseState, props, readObj, sceneLayers, setHeadModel } from './scene.mjs';
import { canvasOf, cropPixels, download, fillFromEdges, fromPixels, isolateScene, loadImage, polygonMask, removeBackground, whitenPhoto } from './raster.mjs';
import { readPsd, writePsd } from './psd.mjs';
import { setupListing } from './listing.mjs';
import { imageTexture } from './render.mjs';

const $ = id => document.getElementById(id);
const shapes = {
  brand: '<path d="M4 5h16l-4 4H8l4 4h7l-4 4H8l4 3m3-15L6 14m12-5L9 18"/>',
  layout: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m6-16v16"/>',
  box: '<path d="m4 7 8-4 8 4v10l-8 4-8-4zm0 0 8 4 8-4m-8 4v10M8 5l8 4"/>',
  save: '<path d="M5 4h12l3 3v13H4V4zm3 0v6h8V4m-8 16v-6h8v6"/>',
  download: '<path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/>',
  upload: '<path d="M12 16V4m-4 4 4-4 4 4M5 16v4h14v-4"/>',
  chevron: '<path d="m7 10 5 5 5-5"/>',
  layers: '<path d="m3 8 9-5 9 5-9 5zm0 4 9 5 9-5m-18 4 9 5 9-5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>', minus: '<path d="M5 12h14"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2 6m2-11v5h-5"/>',
  cube: '<path d="m4 7 8-4 8 4v10l-8 4-8-4zm0 0 8 4 8-4m-8 4v10"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1.5"/><path d="m4 16 5-4 4 3 3-4 5 5"/>',
  move: '<path d="M12 3v18M3 12h18m-12-6 3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3m12-6 3 3-3 3"/>',
  sliders: '<path d="M5 3v4m0 4v10m7-18v9m0 4v5m7-18v3m0 4v11M3 7h4v4H3zm7 5h4v4h-4zm7-6h4v4h-4z"/>',
  folder: '<path d="M3 6h6l2 2h10v11H3z"/>', close: '<path d="m6 6 12 12M18 6 6 18"/>',
  sparkle: '<path d="m12 2 2.3 6.7L21 11l-6.7 2.3L12 20l-2.3-6.7L3 11l6.7-2.3zM19 16v5m-2.5-2.5h5"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 5V4H4v12h1"/>',
  eye: '<path d="M2 12s3.5-5 10-5 10 5 10 5-3.5 5-10 5-10-5-10-5z"/><circle cx="12" cy="12" r="2"/>',
  hidden: '<path d="m4 4 16 16m1-8s-3.5 5-9 5c-5.5 0-9-5-9-5s1.5-2 3-3m4-2c5-1 8 1 11 5"/>',
  person: '<circle cx="12" cy="4" r="2"/><path d="m6 13 2-5h8l2 5m-6 0v3m-2-6-1 11m5-11 1 11"/>',
  sit: '<circle cx="12" cy="4" r="2"/><path d="m12 8-1 7h5l2 5M8 11v6h6m-4 1-1 3m3-12 5 2"/>',
  raise: '<circle cx="12" cy="4" r="2"/><path d="M6 4v4l3 2 1 4-1 7m5-11 1 11m2-8-2-5h-4"/>',
  cup: '<path d="M6 6h12l-1.6 14H7.6zM5 6l1.5-3h11L19 6M7 11h10"/>',
  rotate: '<path d="M5 8a8 8 0 1 1 1 9m-2-6V6m0 5h5"/>',
  shirt: '<path d="m8 4-5 3 2 5 3-1v9h8v-9l3 1 2-5-5-3-2 3h-4z"/>',
  umbrella: '<path d="M2 12a10 9 0 0 1 20 0c-2-2-4-2-6 0-2-2-6-2-8 0-2-2-4-2-6 0zm10-9v15a2 2 0 0 0 4 0"/>',
  necklace: '<path d="M4 4c1 8 4 12 8 12s7-4 8-12m-8 12 2 2-2 3-2-3z"/>',
  shoe: '<path d="m3 10 6 1 2-4h3l3 7 4 2v3H3zM3 16h18"/>',
  lasso: '<path d="M11 16c-6 1-8-2-8-5 0-4 4-6 9-6s9 2 9 6c0 3-3 5-6 5m-4 0c0-2 3-2 3 0 0 3-5 4-7 2"/>',
  link: '<path d="m10 14 4-4m-1-3 2-2a3 3 0 1 1 4 4l-3 3m-2 2-3 4a3 3 0 1 1-4-4l3-3"/>',
  trash: '<path d="M4 6h16M9 6V3h6v3M6 6l1 14h10l1-14m-8 4v6m4-6v6"/>',
};

function icon(name) { return '<span data-icon="' + name + '"></span>'; }
function renderIcons(scope = document) {
  for (const element of scope.querySelectorAll('[data-icon]:empty')) {
    element.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + (shapes[element.dataset.icon] ?? shapes.box) + '</svg>';
  }
}
const safe = value => String(value).replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[char]);
const constr = (value, min, max, fallback = 0) => Number.isFinite(Number(value)) ? Math.max(min, Math.min(max, Number(value))) : fallback;
const colorValue = (s, or) => typeof s === 'string' && /^#[\da-f]{6}$/i.test(s) ? s : or;
const basename = s => s.replace(/\.[^.]+$/, '');
const groupNames = { top: '上衣颜色', pants: '裤子颜色', cord: '抽绳颜色', metal: '抽绳金属头', skin: '模特肤色' };
const sceneCanvas = $('canvas');
const ctx = sceneCanvas.getContext('2d');
const state = {
  settings: { ...defaults }, mode: 'scene', assets: [], layers: [], selected: 'front', tab: 'pose', docWidth: 0, docHeight: 0,
  view: { yaw: .27, pitch: .045, zoom: 1 }, solo: null, title: '服装设计工作台', texture: null, hiddenGroups: new Set(['人物', '裤子裁片', '配饰']),
};
let displayPose = poseState('stand');
let animation = 0, raf = 0, toastTimer, pointer = null, lasso = null, undo = [];

function notice(message, error = false) {
  const element = $('toast');
  clearTimeout(toastTimer);
  element.textContent = message;
  element.classList.toggle('error', error);
  element.hidden = false;
  toastTimer = setTimeout(() => { element.hidden = true; }, 4200);
}

const selected = () => state.assets.find(layer => layer.id === state.selected);
const normalView = () => ({ yaw: .27, pitch: .045, zoom: 1 });
const sceneLabel = layer => layer.id === 'held' ? (state.solo === 'custom' || state.settings.held === 'custom' ? state.settings.mesh?.name ?? '导入物品' :
  props[state.solo ?? state.settings.held] ?? '手持素材') : layer.name;
const baseLayer = layer => ['front','back','collar','leftSleeve','rightSleeve'].includes(layer.id) ? state.settings.top :
  ['waist','leftLeg','rightLeg'].includes(layer.id) ? state.settings.pants : layer.id === 'cord' ? state.settings.cord :
    layer.id === 'metal' ? state.settings.metal : layer.color;

function updateLayerPanel() {
  const bindable = state.mode === 'scene' ? state.assets.filter(asset => asset.anchor) : state.assets;
  const data = state.mode === 'scene' ? [...state.layers, ...bindable] : bindable;
  const groups = new Map();
  for (const item of data) {
    const group = item.group ?? (item.anchor ? '绑定素材' : '导入素材');
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(item);
  }
  $('layer-count').textContent = data.length + ' 个图层';
  $('layers').innerHTML = [...groups].map(([name, items]) => {
    const closed = state.hiddenGroups.has(name);
    const rows = items.map(layer => {
      const label = safe(sceneLabel(layer));
      return '<div class="layer' + (layer.id === state.selected ? ' selected' : '') + (layer.visible ? '' : ' disabled') + '"><button class="layer-name" data-select="' +
        layer.id + '" title="' + label + '"><span class="layer-thumb" style="background-color:' + (baseLayer(layer) ?? '#c0ccbe') + '"></span><span>' + label +
        '</span></button><button class="icon-button" data-visibility="' + layer.id + '" aria-label="' + (layer.visible ? '隐藏' : '显示') + label + '">' +
        icon(layer.visible ? 'eye' : 'hidden') + '</button></div>';
    }).join('');
    return '<div class="layer-group"><button class="group-heading" data-group="' + safe(name) + '" aria-expanded="' + !closed + '">' +
      icon('chevron') + safe(name) + '<span class="group-count">' + items.length + '</span></button><div ' + (closed ? 'hidden' : '') + '>' + rows + '</div></div>';
  }).join('');
  renderIcons($('layers'));
}

const propSection = (title, contents) => '<section class="prop-section"><h3>' + title + '</h3>' + contents + '</section>';
function option(label, glyph, key, value, on) {
  return '<button class="option' + (on ? ' active' : '') + '" data-action="' + key + '" data-value="' + value + '" aria-pressed="' + on + '">' + icon(glyph) + safe(label) + '</button>';
}
function button(label, glyph, key) { return '<button class="outline wide" data-action="' + key + '">' + icon(glyph) + label + '</button>'; }
function select(label, key, values, current) {
  return '<div class="row-field"><label for="property-' + key + '">' + label + '</label><select id="property-' + key + '" data-setting="' + key + '">' +
    Object.entries(values).map(([value, description]) => '<option value="' + safe(value) + '"' + (value === String(current) ? ' selected' : '') + '>' + safe(description) + '</option>').join('') +
    '</select></div>';
}
function field(label, key, type, value, limits = '') {
  return '<div class="row-field"><label for="property-' + key + '">' + label + '</label><input id="property-' + key + '" data-setting="' + key + '" type="' + type +
    '" value="' + safe(value) + '" ' + limits + '></div>';
}

function modelProperties() {
  const settings = state.settings;
  const asset = selected();
  if (state.tab === 'pose') {
    return propSection('动作预设', '<div class="cards">' + Object.entries(poses).map(([value, pose]) => option(pose.name, pose.icon, 'pose', value, settings.pose === value)).join('') + '</div>') +
      propSection('模特与款式', select('模特体型', 'figure', figures, settings.figure) + select('上衣版型', 'garment', garmentStyles, settings.garment) +
        select('裤子', 'hidePants', { false: '显示裤子', true: '移除裤子' }, settings.hidePants)) +
      propSection('动作微调', field('抬高手腕', 'raiseAmount', 'range', settings.raiseAmount, 'min="-1" max="1" step=".02"') +
        field('模特肤色', 'skin', 'color', settings.skin)) +
      propSection('已绑定素材', asset ? assetFields(asset) : '<p>在「平面素材」里选择裁片并指定绑定位置。</p>');
  }
  if (state.tab === 'fabric') {
    const q = ['#d4bd97', '#f7f7f4', '#a3b7a2', '#6c8379', '#655c56'];
    return propSection('上衣颜色', '<div class="swatches">' + q.map(color => '<button class="swatch' + (settings.top === color ? ' active' : '') + '" data-action="swatch" data-value="' +
      color + '" aria-label="颜色 ' + color + '" style="--swatch:' + color + '"></button>').join('') +
      '<input type="color" value="' + settings.top + '" data-setting="top" aria-label="自定义上衣颜色"></div>') +
      propSection('布料和图案', select('布料', 'material', materials, settings.material) +
        select('图案', 'pattern', { plain: '纯色', stripe: '横条纹' }, settings.pattern) +
        button(settings.texture ? '更换参考布料图片' : '导入参考布料图片', 'upload', 'texture') +
        button('去图案，保留衣服颜色', 'sparkle', 'clear-pattern') + button('衣服与裤子纯白', 'shirt', 'white')) +
      propSection('裤子与辅料', field(groupNames.pants, 'pants', 'color', settings.pants) +
        field(groupNames.cord, 'cord', 'color', settings.cord) + field(groupNames.metal, 'metal', 'color', settings.metal));
  }
  const current = ['overlay', 'none'].includes(settings.held) ? 'none' : settings.held;
  const choices = settings.mesh ? { ...props, custom: '自有模型' } : props;
  return propSection('手持配饰', '<div class="cards">' + Object.entries(choices).map(([value,label]) =>
    option(label, value === 'none' ? 'close' : value === 'custom' ? 'cube' : value, 'held', value, current === value)).join('') +
    '</div><p>换上新物品后，原有手持物会隐藏。</p>') +
    propSection('单独查看物品', select('3D 物品', 'solo', { '': '显示模特', ...Object.fromEntries(Object.entries(choices).filter(([key]) => key !== 'none')) }, state.solo ?? '')) +
    propSection('自有物品', button('导入物品图片', 'upload', 'import') + button('导入 3D 物品（OBJ）', 'cube', 'mesh') +
      (settings.mesh ? field('手持大小', 'meshScale', 'range', settings.meshScale, 'min=".035" max=".65" step=".005"') +
        field('模型转角', 'meshYaw', 'range', settings.meshYaw, 'min="-180" max="180" step="1"') + field('模型颜色', 'meshColor', 'color', settings.meshColor) : '') +
      (asset ? assetFields(asset) : ''));
}

function assetFields(asset) {
  return select('绑定位置', 'anchor', { '': '未绑定', ...anchors }, asset.anchor ?? '') +
    field('大小', 'scale', 'range', asset.scale, 'min=".025" max="1.40" step=".005"') +
    field('水平偏移', 'offsetX', 'range', asset.offsetX, 'min="-.55" max=".55" step=".002"') +
    field('垂直偏移', 'offsetY', 'range', asset.offsetY, 'min="-.55" max=".55" step=".002"');
}

function imageProperties() {
  const asset = selected();
  if (!asset) return propSection('导入素材', button('导入 PSD、JPG 或 PNG', 'upload', 'import'));
  if (state.tab === 'bind') {
    return propSection('绑定到 3D 模特', assetFields(asset) +
      button('替换模特右手物品', 'link', 'bind-hand') + button('在 3D 场景查看', 'cube', 'to-scene'));
  }
  if (state.tab === 'photo') {
    return propSection('去色与纯白', button('淡化图案，保留大致明暗', 'sparkle', 'softwhite') +
      button('填充为纯白', 'shirt', 'flatwhite') + button('撤销上次像素修改', 'refresh', 'undo') +
      '<p>先把衣物抠成独立图层，再应用到该层。</p>');
  }
  return propSection('当前图层', field('图层名称', 'assetName', 'text', asset.name, 'maxlength="100"') +
    field('不透明度', 'opacity', 'range', asset.opacity, 'min="0" max="1" step=".01"')) +
    propSection('抠图与裁片', field('边缘相近度', 'tolerance', 'range', asset.tolerance, 'min="3" max="145" step="1"') +
      button('移除纯色背景', 'sparkle', 'remove-background') +
      button(lasso?.kind === 'split' ? '完成圈选并分层' : '手绘圈选并分层', 'lasso', 'lasso-split') +
      button(lasso?.kind === 'erase' ? '完成圈选并清除' : '圈选并清除区域', 'lasso', 'lasso-erase') +
      button(lasso?.kind === 'fill' ? '完成圈选并补画' : '补画均匀背景', 'image', 'lasso-fill') +
      (lasso ? button('取消圈选', 'close', 'cancel-lasso') + '<p>在画布点击多个顶点，可双击最后一个点完成。</p>' : '') +
      button('撤销上次像素修改', 'refresh', 'undo')) +
    propSection('管理图层', button('删除当前图层', 'trash', 'delete'));
}

function updateInterface() {
  $('project-title').textContent = state.title;
  $('project-tag').textContent = state.mode === 'scene' ? '3D 样衣' : (state.assets.length ? '平面项目' : '平面模式');
  $('scene-mode').classList.toggle('active', state.mode === 'scene');
  $('image-mode').classList.toggle('active', state.mode === 'image');
  $('scene-mode').setAttribute('aria-pressed', state.mode === 'scene');
  $('image-mode').setAttribute('aria-pressed', state.mode === 'image');
  $('view-controls').hidden = state.mode !== 'scene';
  $('empty-stage').hidden = state.mode === 'scene' || state.assets.length > 0;
  $('stage').classList.toggle('image-stage', state.mode === 'image');
  sceneCanvas.classList.toggle('lasso', Boolean(lasso));
  $('stage-caption').textContent = state.mode === 'scene' ? '实时预览' : (state.assets.length ? state.docWidth + ' × ' + state.docHeight + ' px' : '平面预览');
  $('stage-hint').innerHTML = icon(state.mode === 'scene' ? 'move' : 'lasso') + (state.mode === 'scene' ? '拖动旋转 · 滚动缩放' : '滚动缩放 · 支持多图层');
  $('stage-state').textContent = state.mode === 'scene' ? (state.solo === 'custom' ? state.settings.mesh?.name ?? '导入物品' :
    state.solo ? props[state.solo] : poses[state.settings.pose].name) : (lasso ? '圈选中' : '平面');
  const tabs = state.mode === 'scene' ? { pose: '姿势', fabric: '材质', prop: '配饰' } : { cut: '抠图', bind: '绑定', photo: '去图案' };
  if (!Object.hasOwn(tabs, state.tab)) state.tab = Object.keys(tabs)[0];
  $('property-tabs').innerHTML = Object.entries(tabs).map(([key, text]) => '<button class="tab' + (key === state.tab ? ' active' : '') + '" data-tab="' + key + '">' + text + '</button>').join('');
  $('properties').innerHTML = state.mode === 'scene' ? modelProperties() : imageProperties();
  renderIcons();
  updateLayerPanel();
  onFrame();
}

function drawFlat(canvas, transform) {
  const target = canvas.getContext('2d');
  for (const asset of state.assets) {
    if (!asset.visible) continue;
    target.globalAlpha = asset.opacity;
    target.drawImage(asset.image, transform.x + asset.x * transform.scale, transform.y + asset.y * transform.scale,
      asset.image.width * transform.scale, asset.image.height * transform.scale);
  }
  target.globalAlpha = 1;
}

function imageTransform(width, height) {
  const scale = Math.min(width * .88 / (state.docWidth || 1), height * .88 / (state.docHeight || 1)) * state.view.zoom;
  return { scale, x: (width - state.docWidth * scale) / 2, y: (height - state.docHeight * scale) / 2 };
}

function onFrame() {
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    const width = sceneCanvas.clientWidth, height = sceneCanvas.clientHeight;
    if (!width || !height) return;
    const scale = state.mode === 'scene' ? Math.min(2, Math.max(1.45, devicePixelRatio || 1)) : Math.min(2, devicePixelRatio || 1);
    const w = Math.round(width * scale), h = Math.round(height * scale);
    if (sceneCanvas.width !== w || sceneCanvas.height !== h) {
      sceneCanvas.width = w;
      sceneCanvas.height = h;
    }
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (state.mode === 'scene') {
      const scene = makeScene(state.settings, displayPose, state.view, width, height, state.layers, state.assets, state.texture, state.solo);
      drawScene(ctx, scene, true);
    } else {
      const transform = imageTransform(width, height);
      drawFlat(sceneCanvas, transform);
      if (lasso?.points.length) {
        ctx.beginPath();
        lasso.points.forEach(([x,y], i) => ctx[i === 0 ? 'moveTo' : 'lineTo'](x * transform.scale + transform.x, y * transform.scale + transform.y));
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 3;
        ctx.stroke();
        ctx.strokeStyle = '#235942';
        ctx.lineWidth = 1.6;
        ctx.setLineDash([5, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    $('reset-view').textContent = Math.round(state.view.zoom * 100) + '%';
    for (const b of $('view-controls').querySelectorAll('button')) {
      b.classList.toggle('active', Math.abs(Math.sin((state.view.yaw - Number(b.dataset.angle)) / 2)) < .065);
    }
  });
}

function setPose(pose) {
  if (!Object.hasOwn(poses, pose)) return;
  cancelAnimationFrame(animation);
  state.solo = null;
  const from = displayPose;
  const target = poseState(pose);
  const start = performance.now();
  const duration = matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : 380;
  state.settings.pose = pose;
  function step(now) {
    const t = Math.min((now - start) / duration, 1);
    displayPose = interpolatePose(from, target, t * t * (3 - 2 * t));
    onFrame();
    if (t < 1) animation = requestAnimationFrame(step);
  }
  animation = requestAnimationFrame(step);
}

function setMode(mode) {
  state.mode = mode;
  state.view = normalView();
  lasso = null;
  if (mode === 'image' && !selected()) state.selected = state.assets.at(-1)?.id ?? '';
  if (mode === 'scene' && (!selected() || !selected().anchor)) state.selected = 'front';
  updateInterface();
}

function makeAsset(image, item = {}) {
  return { id: crypto.randomUUID(), image, name: String(item.name || '图层').slice(0, 100), x: Math.trunc(constr(item.x, -50000, 50000)), y: Math.trunc(constr(item.y, -50000, 50000)),
    visible: item.visible !== false, opacity: constr(item.opacity ?? 1, 0, 1), anchor: Object.hasOwn(anchors, item.anchor) ? item.anchor : '',
    handProp: item.handProp === true,
    scale: constr(item.scale ?? .24, .025, 1.4), offsetX: constr(item.offsetX, -.55, .55), offsetY: constr(item.offsetY, -.55, .55),
    tolerance: constr(item.tolerance ?? 35, 3, 145) };
}

async function readTexture(source) {
  const image = await loadImage(source);
  const small = canvasOf(48, 48);
  const cc = small.getContext('2d');
  cc.drawImage(image, 0, 0, 48, 48);
  return { png: small.toDataURL('image/png'), pixels: cc.getImageData(0, 0, 48, 48) };
}

function snapshot() {
  const { assets, selected, docWidth, docHeight } = state;
  undo.push({ assets: assets.map(asset => ({ ...asset })), selected, docWidth, docHeight });
  if (undo.length > 9) undo.shift();
}

async function loadProject(file) {
  const project = JSON.parse(await file.text());
  if (project.version !== 1 || !Array.isArray(project.assets) || project.assets.length > 256) throw new Error('项目文件格式无法识别');
  const settings = { ...defaults };
  for (const key of Object.keys(groupNames)) settings[key] = colorValue(project.settings?.[key], defaults[key]);
  for (const [name, choices] of Object.entries({ garment: garmentStyles, pose: poses, figure: figures, material: materials, held: { ...props, overlay: '手持素材', custom: '自有模型' }, pattern: { plain: 1, stripe: 1 } })) {
    if (Object.hasOwn(choices, project.settings?.[name])) settings[name] = project.settings[name];
  }
  if (isMesh(project.settings?.mesh)) settings.mesh = project.settings.mesh;
  if (!settings.mesh && settings.held === 'custom') settings.held = 'none';
  settings.meshScale = constr(project.settings?.meshScale ?? defaults.meshScale, .035, .65);
  settings.meshYaw = constr(project.settings?.meshYaw, -180, 180);
  settings.meshColor = colorValue(project.settings?.meshColor, defaults.meshColor);
  settings.hidePants = project.settings?.hidePants === true;
  settings.raiseAmount = constr(project.settings?.raiseAmount, -1, 1);
  const assetList = [];
  let total = 0;
  for (const item of project.assets) {
    if (typeof item.png !== 'string' || !item.png.startsWith('data:image/png;base64,')) throw new Error('项目中存在无法识别的素材');
    const image = await loadImage(item.png);
    total += image.width * image.height;
    if (total > 32_000_000) throw new Error('项目图层总像素超过本地处理上限');
    assetList.push(makeAsset(image, item));
  }
  const docWidth = Math.round(constr(project.docWidth, 0, 16000));
  const docHeight = Math.round(constr(project.docHeight, 0, 16000));
  if (docWidth * docHeight > 16_000_000 || (project.mode === 'image' && assetList.length && (!docWidth || !docHeight))) throw new Error('项目画布尺寸无效');
  const encoded = project.settings?.texture;
  const texture = typeof encoded === 'string' && encoded.startsWith('data:image/png;base64,') ? await readTexture(encoded) : null;
  settings.texture = texture?.png ?? null;
  cancelAnimationFrame(animation);
  displayPose = poseState(settings.pose);
  state.settings = settings;
  state.assets = assetList;
  state.layers = sceneLayers.map(layer => ({ ...layer, visible: project.visibility?.[layer.id] !== false }));
  state.title = String(project.title || '服装设计工作台').slice(0, 100);
  state.solo = (project.solo === 'custom' && settings.mesh) || (Object.hasOwn(props, project.solo) && project.solo !== 'none') ? project.solo : null;
  state.docWidth = docWidth;
  state.docHeight = docHeight;
  state.texture = texture?.pixels ?? null;
  undo = [];
  setMode(project.mode === 'image' ? 'image' : 'scene');
  state.view = { yaw: constr(project.view?.yaw, -500, 500, .27), pitch: constr(project.view?.pitch, -.72, .72, .045), zoom: constr(project.view?.zoom, .4, 2.6, 1) };
  onFrame();
}

async function importFiles(files) {
  const failures = [];
  let imported = 0;
  for (const file of files) {
    try {
      if (file.name.toLowerCase().endsWith('.json')) {
        await loadProject(file);
      } else if (file.name.toLowerCase().endsWith('.psd')) {
        const psd = await readPsd(await file.arrayBuffer());
        checkImport(psd.width, psd.height, psd.layers);
        snapshot();
        state.docWidth = Math.max(state.docWidth, psd.width);
        state.docHeight = Math.max(state.docHeight, psd.height);
        state.assets.push(...psd.layers.map(layer => makeAsset(fromPixels(layer), layer)));
        state.selected = state.assets.at(-1).id;
        setMode('image');
      } else if (/\.(png|jpe?g)$/i.test(file.name)) {
        const image = await loadImage(file);
        checkImport(image.width, image.height, [image]);
        snapshot();
        state.docWidth = Math.max(state.docWidth, image.width);
        state.docHeight = Math.max(state.docHeight, image.height);
        const asset = makeAsset(image, { name: basename(file.name) });
        state.assets.push(asset);
        state.selected = asset.id;
        setMode('image');
      } else throw new Error('支持 PSD、JPG、PNG 和工作台项目');
      imported++;
    } catch (error) {
      failures.push(file.name + '：' + error.message);
    }
  }
  if (failures.length) notice(failures[0] + (failures.length > 1 ? '（共 ' + failures.length + ' 项）' : ''), true);
  else if (imported) notice('已导入 ' + imported + ' 个文件');
}

function checkImport(width, height, additions) {
  if (state.assets.length + additions.length > 256) throw new Error('图层数量超过 256');
  if (Math.max(state.docWidth, width) * Math.max(state.docHeight, height) > 16_000_000) throw new Error('合并后的画布超过 1600 万像素');
  const used = state.assets.reduce((total, asset) => total + asset.image.width * asset.image.height, 0);
  const extra = additions.reduce((total, layer) => total + layer.width * layer.height, 0);
  if (used + extra > 32_000_000) throw new Error('项目图层总像素超过本地处理上限');
}

function applyLasso() {
  if (!lasso || lasso.points.length < 3) return notice('至少选择三个顶点', true);
  const asset = selected();
  if (!asset) return;
  const points = lasso.points.map(([x,y]) => [x - asset.x, y - asset.y]);
  const { width, height } = asset.image;
  const mask = polygonMask(width, height, points);
  if (lasso.kind === 'fill') {
    try {
      const filled = fillFromEdges(asset.image, mask);
      snapshot();
      asset.image = filled;
      lasso = null;
      updateInterface();
    } catch (error) { notice(error.message, true); }
    return;
  }
  const section = canvasOf(width, height);
  const paint = section.getContext('2d');
  paint.drawImage(asset.image, 0, 0);
  paint.globalCompositeOperation = 'destination-in';
  paint.drawImage(mask, 0, 0);
  const cropped = cropPixels(paint.getImageData(0, 0, width, height).data, width, height);
  if (!cropped) return notice('圈选区域内没有当前图层像素', true);
  if (lasso.kind === 'split' && state.assets.length >= 256) return notice('图层数量超过 256', true);
  snapshot();
  const remainder = canvasOf(width, height);
  const render = remainder.getContext('2d');
  render.drawImage(asset.image, 0, 0);
  render.globalCompositeOperation = 'destination-out';
  render.drawImage(mask, 0, 0);
  asset.image = remainder;
  if (lasso.kind === 'split') {
    const part = makeAsset(fromPixels(cropped), { name: asset.name + ' · 裁片', x: asset.x + cropped.x, y: asset.y + cropped.y, opacity: asset.opacity });
    state.assets.splice(state.assets.indexOf(asset) + 1, 0, part);
    state.selected = part.id;
  }
  lasso = null;
  updateInterface();
}

function sceneExportLayers(scene, frame) {
  const layerNames = new Map([...state.layers, ...state.assets].map(layer => [layer.id, sceneLabel(layer)]));
  const layers = isolateScene(scene, frame, layerNames);
  if (state.solo || !layers.length) return layers;
  const { width, height } = frame;
  const render = canvasOf(width, height).getContext('2d', { willReadFrequently: true });
  function addHidden(name, source, ids = null) {
    render.clearRect(0, 0, width, height);
    drawScene(render, ids ? { ...source, primitives: source.primitives.filter(piece => ids.has(piece.id)) } : source);
    const pixels = cropPixels(render.getImageData(0, 0, width, height).data, width, height);
    if (pixels) layers.unshift({ ...pixels, name, visible: false });
  }
  addHidden('人物整图', scene);
  addHidden('整件上衣', scene, new Set(state.layers.filter(layer => layer.group === '上衣裁片').map(layer => layer.id)));
  addHidden('整件裤子', scene, new Set(state.layers.filter(layer => layer.group === '裤子裁片').map(layer => layer.id)));
  if (state.settings.garment !== 'none') {
    for (const [id, name, angle] of [['front', '上衣完整前片', 0], ['back', '上衣完整后片', Math.PI]]) {
      const view = { ...state.view, yaw: angle - displayPose.rotation, pitch: .02 };
      const side = makeScene(state.settings, displayPose, view, width, height, state.layers, [], state.texture);
      addHidden(name, side, new Set([id]));
    }
  }
  return layers;
}

async function output(type) {
  const flat = state.mode === 'image';
  if (!flat) await headReady;
  if (flat && !state.assets.length) return notice('请先导入素材', true);
  const preview = sceneCanvas.getBoundingClientRect();
  const width = flat ? state.docWidth : Math.max(1, Math.round((preview.width || 800) * 1.5));
  const height = flat ? state.docHeight : Math.max(1, Math.round((preview.height || 800) * 1.5));
  if (!width || !height || width * height > 16_000_000) return notice('画布尺寸超过导出范围', true);
  const page = canvasOf(width, height);
  const paint = page.getContext('2d', { willReadFrequently: type === 'psd' });
  if (type === 'jpg') {
    paint.fillStyle = '#fff';
    paint.fillRect(0, 0, width, height);
  }
  let scene;
  if (flat) drawFlat(page, { x: 0, y: 0, scale: 1 });
  else {
    scene = makeScene(state.settings, displayPose, state.view, width, height, state.layers, state.assets, state.texture, state.solo);
    drawScene(paint, scene);
  }
  let blob;
  if (type === 'psd') {
    const frame = paint.getImageData(0, 0, width, height);
    const all = flat ? state.assets.map(({ image, x, y, name, visible, opacity }) => ({
      data: image.getContext('2d').getImageData(0, 0, image.width, image.height).data,
      width: image.width, height: image.height, x, y, name, visible, opacity,
    })) : sceneExportLayers(scene, frame);
    if (!all.length) throw new Error('当前画面没有可导出的图层');
    blob = writePsd(width, height, all, frame.data);
  } else {
    blob = await new Promise(resolve => page.toBlob(resolve, type === 'jpg' ? 'image/jpeg' : 'image/png', .95));
    if (!blob) throw new Error('浏览器无法编码图稿');
  }
  download(blob, state.title + '.' + type);
  notice('已导出 ' + type.toUpperCase());
}

function resetSample() {
  cancelAnimationFrame(animation);
  state.settings = { ...defaults };
  state.layers = sceneLayers.map(layer => ({ ...layer, visible: layer.id !== 'hat' }));
  state.texture = null;
  state.solo = null;
  state.title = '服装设计工作台';
  state.selected = 'front';
  state.tab = 'pose';
  displayPose = poseState('stand');
  setMode('scene');
}

$('layers').addEventListener('click', ({ target }) => {
  const row = target.closest('button');
  if (!row) return;
  const { group, select: id, visibility } = row.dataset;
  if (group) {
    if (state.hiddenGroups.has(group)) state.hiddenGroups.delete(group);
    else state.hiddenGroups.add(group);
  }
  if (id) {
    state.selected = id;
    lasso = null;
  }
  if (visibility) {
    const layer = [...state.layers, ...state.assets].find(item => item.id === visibility);
    layer.visible = !layer.visible;
  }
  updateInterface();
  const item = $('layers').querySelector('[data-select="' + state.selected + '"]');
  if (id && item) item.focus({ preventScroll: true });
});

$('property-tabs').addEventListener('click', ({ target }) => {
  if (!target.dataset.tab) return;
  state.tab = target.dataset.tab;
  updateInterface();
});

$('properties').addEventListener('input', ({ target }) => {
  const key = target.dataset.setting;
  if (!key) return;
  const val = target.value;
  const asset = selected();
  if (key === 'solo') state.solo = val || null;
  else if (key === 'hidePants') state.settings[key] = val === 'true';
  else if (key in defaults) state.settings[key] = target.type === 'range' ? Number(val) : val;
  else if (asset) {
    if (key === 'assetName') asset.name = val;
    else asset[key] = target.type === 'range' ? Number(val) : val;
  }
  if (key === 'assetName' || key === 'top' || key === 'pants' || key === 'cord' || key === 'metal') updateLayerPanel();
  if (key === 'solo') updateInterface();
  if (key === 'anchor') updateLayerPanel();
  onFrame();
});

const action = {
  pose: value => setPose(value),
  held: value => {
    state.settings.held = value;
    const held = state.layers.find(layer => layer.id === 'held');
    held.visible = true;
    state.solo = null;
  },
  swatch: value => { state.settings.top = value; },
  texture: () => $('texture-input').click(),
  mesh: () => $('mesh-input').click(),
  'clear-pattern': () => { state.settings.pattern = 'plain'; state.settings.texture = null; state.texture = null; },
  white: () => { action['clear-pattern'](); state.settings.top = '#ffffff'; state.settings.pants = '#ffffff'; },
  import: () => $('file-input').click(),
  'bind-hand': () => {
    const asset = selected();
    if (!asset) return;
    for (const layer of state.assets) if (layer !== asset && layer.handProp) layer.anchor = '';
    asset.anchor = 'rightHand';
    asset.handProp = true;
    asset.visible = true;
    state.settings.held = 'overlay';
    state.solo = null;
    setMode('scene');
    state.tab = 'prop';
  },
  'to-scene': () => setMode('scene'),
  'remove-background': () => {
    const asset = selected();
    if (!asset) return;
    const image = removeBackground(asset.image, asset.tolerance);
    snapshot();
    asset.image = fromPixels(image);
  },
  softwhite: () => { const asset = selected(); if (asset) { snapshot(); asset.image = whitenPhoto(asset.image, true); } },
  flatwhite: () => { const asset = selected(); if (asset) { snapshot(); asset.image = whitenPhoto(asset.image, false); } },
  undo: () => {
    const last = undo.pop();
    if (last) Object.assign(state, last);
    else notice('当前没有可撤销的像素修改');
  },
  delete: () => {
    snapshot();
    state.assets = state.assets.filter(item => item.id !== state.selected);
    state.selected = state.assets.at(-1)?.id ?? '';
    lasso = null;
  },
  'lasso-split': () => { if (lasso?.kind === 'split') applyLasso(); else lasso = { kind: 'split', points: [] }; },
  'lasso-erase': () => { if (lasso?.kind === 'erase') applyLasso(); else lasso = { kind: 'erase', points: [] }; },
  'lasso-fill': () => { if (lasso?.kind === 'fill') applyLasso(); else lasso = { kind: 'fill', points: [] }; },
  'cancel-lasso': () => { lasso = null; },
};

$('properties').addEventListener('click', ({ target }) => {
  const button = target.closest('[data-action]');
  if (!button) return;
  action[button.dataset.action]?.(button.dataset.value);
  updateInterface();
});

for (const id of ['import-button', 'add-layer', 'empty-import']) $(id).onclick = () => $('file-input').click();
$('sample-button').onclick = resetSample;
$('file-input').onchange = event => {
  const list = [...event.target.files];
  event.target.value = '';
  void importFiles(list);
};
$('texture-input').onchange = async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    const texture = await readTexture(file);
    state.settings.texture = texture.png;
    state.texture = texture.pixels;
    updateInterface();
    notice('已应用参考布料颜色纹理');
  }
  catch (error) { notice(error.message, true); }
};
$('mesh-input').onchange = async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    if (file.size > 4 * 1024 * 1024) throw new Error('请选择 4 MB 以内的 OBJ');
    state.settings.mesh = readObj(await file.text(), basename(file.name).slice(0, 100));
    state.solo = 'custom';
    state.layers.find(layer => layer.id === 'held').visible = true;
    updateInterface();
    notice('已导入 3D 模型');
  } catch (error) { notice(error.message, true); }
};
$('scene-mode').onclick = () => setMode('scene');
$('image-mode').onclick = () => setMode('image');
function zoom(value) { state.view.zoom = constr(value, .4, 2.6, 1); onFrame(); }
$('zoom-in').onclick = () => zoom(state.view.zoom + .15);
$('zoom-out').onclick = () => zoom(state.view.zoom - .15);
$('reset-view').onclick = () => { state.view = normalView(); onFrame(); };
$('view-controls').onclick = ({ target }) => {
  if (!target.dataset.angle) return;
  state.view.yaw = Number(target.dataset.angle);
  state.view.pitch = .045;
  onFrame();
};
sceneCanvas.addEventListener('wheel', event => { event.preventDefault(); zoom(state.view.zoom * Math.exp(-.0013 * event.deltaY)); }, { passive: false });
sceneCanvas.addEventListener('pointerdown', event => {
  if (state.mode === 'image' && lasso) {
    const rect = sceneCanvas.getBoundingClientRect();
    const t = imageTransform(rect.width, rect.height);
    lasso.points.push([(event.clientX - rect.left - t.x) / t.scale, (event.clientY - rect.top - t.y) / t.scale]);
    onFrame();
  }
  if (state.mode !== 'scene') return;
  pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
  sceneCanvas.setPointerCapture(pointer.id);
});
sceneCanvas.addEventListener('pointermove', event => {
  if (pointer?.id !== event.pointerId) return;
  state.view.yaw += (event.clientX - pointer.x) * .012;
  state.view.pitch = constr(state.view.pitch + (event.clientY - pointer.y) * .008, -.72, .72);
  pointer.x = event.clientX;
  pointer.y = event.clientY;
  onFrame();
});
for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) sceneCanvas.addEventListener(name, () => { pointer = null; });
sceneCanvas.addEventListener('dblclick', () => { if (lasso) applyLasso(); });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && lasso) { lasso = null; updateInterface(); }
});
new ResizeObserver(onFrame).observe($('stage'));

$('open-export').onclick = () => {
  if ($('studio-view').hidden) return notice('先切换到设计工作台');
  $('export-dialog').showModal();
};
$('export-dialog').addEventListener('click', event => {
  const button = event.target.closest('[data-export]');
  if (!button) return;
  $('export-dialog').close();
  void output(button.dataset.export).catch(error => notice(error.message, true));
});
$('save-project').onclick = () => {
  try {
    const assets = state.assets.map(({ image, ...other }) => ({ ...other, png: image.toDataURL('image/png') }));
    const payload = { version: 1, assets, mode: state.mode, title: state.title, settings: state.settings, view: state.view, solo: state.solo,
      docWidth: state.docWidth, docHeight: state.docHeight, visibility: Object.fromEntries(state.layers.map(layer => [layer.id, layer.visible])) };
    download(new Blob([JSON.stringify(payload)], { type: 'application/json' }), state.title + '.json');
    notice('已保存可编辑项目');
  } catch (error) { notice(error.message, true); }
};

document.querySelector('.navigation').addEventListener('click', ({ target }) => {
  const button = target.closest('[data-view]');
  if (!button) return;
  for (const item of document.querySelectorAll('[data-view]')) item.classList.toggle('active', item === button);
  $('studio-view').hidden = button.dataset.view !== 'studio';
  $('listing-view').hidden = button.dataset.view !== 'listing';
  onFrame();
});

setupListing($, notice, safe);
const headReady = Promise.all([
  fetch('./assets/model-head.glb').then(response => {
    if (!response.ok) throw new Error('扫描头像载入失败');
    return response.arrayBuffer();
  }),
  fetch('./assets/model-head-color.jpg').then(response => {
    if (!response.ok) throw new Error('肤色贴图载入失败');
    return response.blob();
  }).then(loadImage),
]).then(([geometry, image]) => {
  setHeadModel(geometry, imageTexture(image));
  onFrame();
}).catch(error => console.warn(error));
resetSample();
