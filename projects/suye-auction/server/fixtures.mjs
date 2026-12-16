import { DEFAULT_STEPS } from './bidding.mjs';

export const CURRENT = 'jade-01';
export const HOUR = 3600000;

const agreement = `素叶拍卖交易协议（演示稿）
本地演示仅用于体验竞价流程。所有拍品、身份、成交记录和资金均为示例，请勿填写真实身份、签名或银行资料。正式文本须经运营和法务审核后发布。

一、参拍资格
竞买人应具备相应民事行为能力，以本人身份参拍并确保联系方式、收货资料有效。账号及交易凭证应妥善保管。首次参拍及本协议换版时须完成手写确认。

二、标的查验
请在竞价前查阅尺寸、重量、品相说明及本场须知。照片受光线及显示设备影响，宜结合线下预展查验实物。对标的有疑问，请先联系工作人员。

三、保证金
除经平台确认的免保用户外，竞买人需按专场要求缴纳定额保证金。保证金只用于该场履约，不可消费或抵作拍品款。全场结束后，未中拍者自动原路退款。中拍者须完成本场全部订单付款，线上支付完成后原路退回，线下到账由财务核验后退回。

四、出价及代理
请按页面竞价阶梯出价。首位有效竞买人按起拍价领先，代理系统在上限内应价。同价以服务器先受理者优先。上限仅本人及平台授权人员可查。结拍前可取消未用代理额度，已经公开的有效出价继续生效。

五、延时与撤拍
以服务器计时为准。最后十秒内有效出价将使该件结拍时间增加三十秒，仅一次。后续拍品按相同时间顺延。撤拍保留时间位置，撤拍标的不成交。

六、付款与交付
中拍后请于单件结拍起七十二小时内支付成交价、买方佣金及标示运费。逾期订单关闭，平台与竞买人核实后处理。遇到支付受限请及时联系客服核实对公收款信息。收货时请检查包装和实物，妥善留存凭证。

七、资料与争议
平台在履行交易、对账与处理争议所需范围内留存签署记录和竞价凭证。用户可申请查询、更正或注销账户，尚有交易义务时需先处理完毕。如发生争议，双方可先行协商，并依法寻求解决。

请阅读上述条款及本场须知。签名提交即表示已理解并同意本版协议。`;

export function initialConfig(now) {
  return {
    session: {
      id: CURRENT, title: '玉见山河 · 和田玉专场', subtitle: '素叶拍卖 · 和田玉器专场',
      description: '从温润的白玉到浓翠的碧玉，本场以佩饰、手镯与小件圆雕为线索。欢迎到预展现场，在自然光下细看玉色与刀工。',
      address: '上海市黄浦区人民大道 201 号（演示预展地址）', lat: 31.2304, lng: 121.4752,
      startAt: now - 2 * HOUR, deposit: 500, commission: 5, interval: 120,
      notice: '本场为演示专场。按公示阶梯出价，同价先到者优先。单件最后 10 秒内有有效出价，仅延时一次 30 秒，后续拍品同步顺延。成交款、佣金及运费请在该件结拍后 72 小时内付清。全场结束后按履约情况原路退保。',
      disclaimer: '拍品图像、尺寸、品相与预展地址均为演示资料。正式参拍前请核验实物并了解费用、交付及售后条件。网络可能存在延迟，以服务器有效出价记录为准。法定权利不因本说明受到限制。'
    },
    steps: DEFAULT_STEPS, version: '1.0', agreement
  };
}

const jade = [
  ['白玉平安扣', '42 × 42 × 9 mm', '28.6 g', 5000, 1386, '白玉雕作圆形平安扣，内外两圆相映。素面抛光，边缘收弧，适宜近观玉质与光泽。'],
  ['碧玉手镯', '72 × 72 × 13 mm', '56.8 g', 12800, 982, '圆条碧玉镯，内径约 56 毫米。浓淡玉色沿镯身自然流转，圆润的轮廓保留了素器的简洁。'],
  ['青白玉山水牌', '58 × 36 × 9 mm', '42.7 g', 6800, 871, '山势层叠，水岸留白。浅浮雕以疏密有致的线条表现远山近水，牌身略作倒角。'],
  ['白玉莲花', '36 × 32 × 18 mm', '26.5 g', 3600, 746, '层层莲瓣随形布置，瓣尖微卷。俯视可见层次，侧观轮廓饱满。'],
  ['糖玉瑞兽', '48 × 29 × 25 mm', '53.2 g', 5000, 675, '随糖色分布圆雕瑞兽，四肢收拢，背部弧线流畅，适合掌中把玩。'],
  ['墨玉牌', '56 × 34 × 8 mm', '38.4 g', 2800, 521, '牌形端正，墨色深沉。简洁的轮廓衬出玉面光泽，可配素绳佩戴。'],
  ['青玉圆珠手串', '珠径 12 mm · 16 颗', '43.9 g', 1800, 468, '青玉圆珠成串，颗粒大小相近，色泽清雅。建议结合腕围确认佩戴尺寸。'],
  ['黄玉如意', '61 × 29 × 12 mm', '34.5 g', 9800, 392, '如意头作云纹曲线，柄部细长，色调温暖。转折处抛磨圆和，宜作案头小赏。']
];

export function seedAuctions(app, now) {
  const { run } = app;
  const config = initialConfig(now);
  run('INSERT INTO sessions(id, config) VALUES(?,?)', CURRENT, JSON.stringify(config));
  run('INSERT INTO sessions(id,config,done) VALUES(?,?,1)', 'jade-00', '{}');
  run('INSERT INTO agreements VALUES(?,?,?)', config.version, config.agreement, now - 120 * HOUR);
  for (const [id, name, vip] of [['buyer','听玉',0], ['vip','青禾',1], ['guest1','雨霁',1], ['guest2','云岫',1]]) {
    run('INSERT INTO users(id,nickname,realName,phone,email,address,vip) VALUES(?,?,?,?,?,?,?)',
      id, name, '演示' + name, '13800000000', id + '@example.invalid', '上海市黄浦区示例路 1 号', vip);
    run('INSERT INTO signatures(userId,version,realName,signature,at) VALUES(?,?,?,?,?)',
      id, config.version, '演示' + name, 'DEMO_SEED_ONLY', now - 110 * HOUR);
  }
  run("INSERT INTO users(id,nickname) VALUES('new','初见')");
  for (const [index, [title,spec,weight,startPrice,views,description]] of jade.entries()) {
    const id = String(index+1);
    const image = '/assets/jade-' + id;
    const images = Array.from({length: 8}, (_, i) => image + (i ? '-' + (i+1) : '') + '.jpg');
    const details = {title,spec,weight,startPrice,description,images,image:images[0],video:image+'.mp4',shipping:20};
    const endAt = now + 6 * HOUR + index * 120000;
    run('INSERT INTO lots(id,sessionId,seq,details,price,views,endAt) VALUES(?,?,?,?,?,?,?)',
      id, CURRENT, index+1, JSON.stringify(details), startPrice, views, endAt);
    if (index < 4) {
      let price = startPrice;
      const count = [13,7,5,8][index];
      for (let i = 0; i < count; i++) {
        const user = i % 2 === 0 ? 'guest1' : 'guest2';
        if (i) price += config.steps.findLast(([from]) => price >= from)[1];
        const at = now - HOUR + i * 143000;
        app.appendBid(id, user, price, at);
        run('UPDATE lots SET price=?,leader=?,ceiling=?,proxyAt=? WHERE id=?',price,user,price,at,id);
      }
    }
  }
  run("UPDATE lots SET ceiling=price+400 WHERE id='2'");
  run("INSERT INTO follows VALUES('buyer','1',?)", now-600000);
  run("INSERT INTO visits VALUES('buyer','3',?)", now-450000);
  run("INSERT INTO consignments VALUES('C1001','guest1','白玉云纹佩','一枚云纹佩，拟送春季专场','13800000000','新提交',?)", now-HOUR);
  app.acceptDeposit('buyer', CURRENT, 500, now-HOUR, config.session);
  for (const [id, userId, status, hours, title] of [
    ['101','guest1','offline',85,'青玉竹节佩'], ['102','guest2','closed',78,'白玉无事牌'], ['103','buyer','pending',50,'白玉福豆']
  ]) {
    const at = now - hours * HOUR;
    app.acceptDeposit(userId, 'jade-00', 300, at - HOUR, {notice:'上期演示须知',disclaimer:'上期演示声明'});
    run('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?,?)', 'O'+id, userId, 'jade-00', 'past-'+id, title, 3170, at, at+72*HOUR, status);
  }
  app.notify('admin', 'expired-O102', '上期订单 O102 已逾期，请核实履约情况。', now-6*HOUR);
  app.audit('system','初始化演示数据',null,'本地模拟专场，金额仅用于演示',now-2*HOUR);
}
