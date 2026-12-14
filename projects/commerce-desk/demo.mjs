const demoDay = '2026-12-09';
const timestamp = clock => `${demoDay}T${clock}:00+08:00`;
const reply = (id, author, clock, text) => ({ id, author, at: timestamp(clock), text });

const customers = [
  {
    id: 'pdd-chen', platform: 'pdd', shopId: 'pdd-01', shop: '拾光数码旗舰店',
    name: '陈小满', customerId: 'PDD-208164', color: 'peach', status: 'waiting', unread: 2,
    messages: [
      reply('pdd-chen-1', 'customer', '10:42', '你好，我前天买的耳机已经发货了吗？订单里看到物流信息还没更新。'),
      reply('pdd-chen-2', 'agent', '10:43', '您好，小满！订单已经发出，我帮您查一下最新的物流进度。'),
      reply('pdd-chen-3', 'customer', '10:46', '好呀，我想周末出门用，麻烦帮我看看大概什么时候能到～'),
    ],
    order: {
      id: '251208-614372805129840', status: '运输中', at: '2026-12-08T14:26:00+08:00',
      product: '云感降噪蓝牙耳机', variant: '云雾白 · 标准版', quantity: 1, amount: 299.00,
      image: 'headphones', carrier: '顺丰速运', tracking: 'SF1548206392170',
      progress: '包裹已离开杭州转运中心', progressAt: '2026-12-09T09:18:00+08:00',
    },
  },
  {
    id: 'dy-zhou', platform: 'douyin', shopId: 'dy-01', shop: '拾光生活旗舰店',
    name: '周言', customerId: 'DY-611207', color: 'lilac', status: 'waiting', unread: 1,
    messages: [reply('dy-zhou-1', 'customer', '10:32', '你好，商品拆封后还可以申请退货吗？')],
    order: {
      id: '6918304511200836724', status: '已签收', at: '2026-12-06T12:04:00+08:00',
      product: '暮光无线充电台灯', variant: '暖白色', quantity: 1, amount: 168,
      image: 'lamp', carrier: '中通快递', tracking: 'ZT738559602012',
      progress: '快递已签收', progressAt: '2026-12-08T14:06:00+08:00',
    },
  },
  {
    id: 'dy-you', platform: 'douyin', shopId: 'dy-01', shop: '拾光生活旗舰店',
    name: '一颗柚子', customerId: 'DY-635182', color: 'mint', status: 'active', unread: 0,
    messages: [
      reply('dy-you-1', 'customer', '10:13', '通勤水杯还有浅色的吗？'),
      reply('dy-you-2', 'agent', '10:18', '我帮您确认一下浅色款的库存。'),
    ],
  },
  {
    id: 'pdd-he', platform: 'pdd', shopId: 'pdd-01', shop: '拾光数码旗舰店',
    name: '阿禾', customerId: 'PDD-834905', color: 'sky', status: 'waiting', unread: 1,
    messages: [reply('pdd-he-1', 'customer', '09:57', '可以帮我改一下收货地址吗？')],
    order: {
      id: '261209-614306877125672', status: '待发货', at: '2026-12-09T09:52:00+08:00',
      product: '轻行不锈钢随行杯', variant: '奶油白 · 500 ml', quantity: 1, amount: 85,
      image: 'bottle', carrier: '', tracking: '', progress: '商家正在备货',
    },
  },
  {
    id: 'pdd-lin', platform: 'pdd', shopId: 'pdd-01', shop: '拾光数码旗舰店',
    name: '林森', customerId: 'PDD-612033', color: 'lemon', status: 'active', unread: 0,
    messages: [
      reply('pdd-lin-1', 'customer', '09:39', '这款耳机支持双设备连接吗？'),
      reply('pdd-lin-2', 'agent', '09:41', '我看一下您问的是哪个版本。'),
    ],
  },
  {
    id: 'dy-soda', platform: 'douyin', shopId: 'dy-01', shop: '拾光生活旗舰店',
    name: '苏打气泡', customerId: 'DY-234053', color: 'rose', status: 'resolved', unread: 0,
    messages: [
      reply('dy-soda-1', 'customer', '09:06', '谢谢，我找到电子发票了。'),
      reply('dy-soda-2', 'agent', '09:08', '好的，祝您使用愉快！'),
    ],
  },
  {
    id: 'pdd-wan', platform: 'pdd', shopId: 'pdd-01', shop: '拾光数码旗舰店',
    name: '江晚', customerId: 'PDD-538992', color: 'slate', status: 'resolved', unread: 0,
    messages: [reply('pdd-wan-1', 'customer', '08:50', '收到啦，问题解决了，非常感谢。')],
  },
];

export const seedConversations = customers.map(record => ({
  order: null,
  ...record,
  updatedAt: record.messages.at(-1).at,
}));

export function demoSuggestion(conversation) {
  const question = conversation.messages.filter(message => message.author === 'customer').at(-1)?.text ?? '';
  const { order } = conversation;
  if (question.includes('退货')) {
    return '您好，能否退货要结合商品的售后规则和拆封后的实际状态确认。您可以先从订单页进入售后入口，我也可以帮您核实适用的条件。';
  }
  if (question.includes('地址')) {
    return '您好，我先为您确认包裹是否已交运。建议您在原平台的订单页提交地址修改申请，具体结果请以订单页的更新为准。';
  }
  if (order?.carrier && order.progress) {
    return `您好，您的包裹由${order.carrier}配送，最新进度为「${order.progress}」。目前还没有确认的送达时间，可在订单页查看后续物流更新。`;
  }
  return '您好，已收到您的消息。我帮您核实具体情况，确认后再给您答复。';
}
