export const tools = {
  original: { name: '原创视频', icon: 'video', color: 'violet', description: '上传图片与文字，生成文案和视频', cost: 60, art: 'coast' },
  remake: { name: '视频复刻', icon: 'copy', color: 'blue', description: '保留剧情节奏，重塑人物与场景', cost: 80, art: 'city' },
  director: { name: '超级导演', icon: 'clapper', color: 'pink', description: '从创意脚本到 3–5 分钟长视频', cost: 240, art: 'desert' },
  mix: { name: '智能混剪', icon: 'layers', color: 'mint', description: '排列素材，拼接成片', cost: 0, art: 'coast' },
  avatar: { name: '口播数字人', icon: 'person', color: 'amber', description: '输入文案或录音，合成对口型视频', cost: 0, art: 'portrait' },
  editor: { name: '剪辑工作台', icon: 'scissors', color: 'cyan', description: '裁剪片段，添加字幕，导出成片', cost: 0, art: 'city' },
  describe: { name: '图生文', icon: 'scan', color: 'violet', description: '读取图片内容并生成描述或营销文案', cost: 0 },
  imagine: { name: '文生图', icon: 'image', color: 'pink', description: '用文字生成封面、分镜或参考图片', cost: 0 },
};

export const models = {
  'seed-2-mini': 'Seed 2.0 mini', 'seed-2-fast': 'Seed 2.0 fast',
  'seed-25': 'Seed 2.5', 'seed-25-flash': 'Seed 2.5 Flash',
};

export const platforms = { douyin: '抖音', kuaishou: '快手', channels: '微信视频号', xiaohongshu: '小红书' };

export const samples = [
  { id: 'sample-coast', title: '海岸线 · 旅行灵感短片', kind: 'original', status: 'completed', art: 'coast', duration: '00:03', date: '2026-12-07' },
  { id: 'sample-city', title: '夜行城市 · 朋克风复刻', kind: 'remake', status: 'completed', art: 'city', duration: '00:03', date: '2026-12-06' },
  { id: 'sample-desert', title: '沙丘之上 · 品牌故事', kind: 'director', status: 'draft', art: 'desert', duration: '03:12', date: '2026-12-05' },
  { id: 'sample-portrait', title: '产品开箱 · 数字人口播', kind: 'avatar', status: 'completed', art: 'portrait', duration: '00:03', date: '2026-12-04' },
];

export const plans = {
  creator: { name: '创作者月度套餐', amount: 6900, credits: 1500, days: 30 },
  studio: { name: '工作室买断', amount: 69900, credits: 15000, days: null },
};
