import { ApiError, check, integer, reachable, validateSteps } from './bidding.mjs';
import { CURRENT } from './fixtures.mjs';

function toFen(value, label) {
  check(typeof value === 'number',label + '必须为数字');
  const fen = Math.round(value * 100);
  check(Number.isSafeInteger(fen) && fen >= 0 && fen / 100 === value,
    label + '须为非负金额且最多两位小数');
  return fen;
}

export function adminActions(app) {
  const { one, all, run, audit, notify, text } = app;
  const defaults = {title:100,notice:15000,disclaimer:15000,description:3000,address:250,subtitle:100};
  function updateSession(body, now) {
    const config = app.config();
    const {session} = config;
    for (const [key,max] of Object.entries(defaults)) {
      if (key in body) session[key] = text(body[key],key,max);
    }
    if ('deposit' in body) {
      check(integer(body.deposit),'保证金必须为正整数');
      // Historical deposits remain fixed at their original amount.
      session.deposit = body.deposit;
    }
    if ('commission' in body) {
      check(typeof body.commission === 'number' && body.commission >= 0 && body.commission <= 100 &&
        Math.round(body.commission * 100) / 100 === body.commission,'佣金须为 0 至 100，最多保留两位小数');
      session.commission = body.commission;
    }
    if ('interval' in body && body.interval !== session.interval) {
      check(integer(body.interval,30,86400),'结拍间隔为 30 至 86400 秒');
      const future = all('SELECT * FROM lots WHERE sessionId=? AND endAt>? ORDER BY seq',CURRENT,now);
      let anchor = future[0]?.endAt;
      for (const l of future.slice(1)) {
        anchor += body.interval * 1000 + (l.extended ? 30000 : 0);
        run('UPDATE lots SET endAt=? WHERE id=?',anchor,l.id);
      }
      session.interval = body.interval;
    }
    if ('steps' in body) {
      config.steps = validateSteps(body.steps);
      for (const lot of all("SELECT * FROM lots WHERE sessionId=? AND status='live' AND ceiling>price",CURRENT)) {
        check(reachable(lot.price,lot.ceiling,config.steps),'新阶梯无法到达在用代理价，请保留原阶梯',409);
      }
    }
    const version = text(body.version ?? config.version,'协议版本',50);
    const agreement = text(body.agreement ?? config.agreement,'协议',30000);
    if (version !== config.version) {
      check(!one('SELECT 1 FROM agreements WHERE version=?',version),'历史版本号不可重复使用',409);
      run('INSERT INTO agreements VALUES(?,?,?)',version,agreement,now);
      Object.assign(config,{version,agreement});
    } else check(agreement === config.agreement,'正文已修改，请指定新版本号',409);
    run('UPDATE sessions SET config=? WHERE id=?',JSON.stringify(config),CURRENT);
    audit('admin','修改专场设置',null,session.title + ' · ' + Object.keys(body).join('、') + ' · 协议 ' + config.version,now);
  }

  function addLot(body,now) {
    check(!one('SELECT done FROM sessions WHERE id=?',CURRENT).done,'专场已结束，无法继续添加拍品',409);
    const {session} = app.config();
    const last = one('SELECT seq,endAt FROM lots WHERE sessionId=? ORDER BY seq DESC LIMIT 1',CURRENT);
    const n = last.seq + 1;
    const {startPrice,shipping=0} = body;
    check(integer(startPrice,0) && integer(shipping,0),'起拍价与运费必须是非负整数');
    const asset = url => {
      check(typeof url === 'string' && url.length <= 2048 &&
        (/^\/assets\/[a-zA-Z0-9._/-]+$/.test(url) || /^https:\/\/[^\s'"<>]+$/i.test(url)) &&
        !url.includes('..'),'图片或视频请用 /assets/ 路径或 HTTPS 地址');
      return url;
    };
    const image = asset(body.image || '/assets/jade-1.jpg');
    const images = body.images ?? [image];
    check(Array.isArray(images) && images.length >= 1 && images.length <= 8,'请提供 1 至 8 张图片');
    const details = {
      title:text(body.title,'拍品名称',100), image, images:images.map(asset),video:body.video ? asset(body.video) : '',
      startPrice, spec:text(body.spec,'规格',100), weight:text(body.weight,'重量',60), shipping,
      description:text(body.description,'介绍',6000)
    };
    run('INSERT INTO lots(id,sessionId,seq,details,price,endAt) VALUES(?,?,?,?,?,?)',
      String(n),CURRENT,n,JSON.stringify(details),startPrice,last.endAt+session.interval*1000);
    audit('admin','新增拍品',null,'LOT ' + n + ' · ' + details.title,now);
    return {ok:true,id:String(n)};
  }

  function admin(path,b,now) {
    let match;
    if (path === '/api/admin/session') updateSession(b,now);
    else if (path === '/api/admin/lots') return addLot(b,now);
    else if ((match = path.match(/^\/api\/admin\/lots\/([^/]+)\/withdraw$/))) {
      const lot = app.getLot(match[1]);
      const reason = text(b.reason,'撤拍原因',500);
      check(lot.status === 'live' || lot.status === 'upcoming','该拍品已结束',409);
      run("UPDATE lots SET status='withdrawn',ceiling=price WHERE id=?",lot.id);
      run("DELETE FROM notifications WHERE event=?", 'closing-'+lot.id);
      const users = all('SELECT userId FROM follows WHERE lotId=? UNION SELECT userId FROM bids WHERE lotId=?',lot.id,lot.id);
      for (const {userId} of users) notify(userId,'withdraw-'+lot.id,'《'+ JSON.parse(lot.details).title +'》已撤拍。',now);
      audit('admin','撤拍',null,'LOT '+lot.seq+' · '+reason,now);
      app.tick(now);
    } else if ((match = path.match(/^\/api\/admin\/users\/([^/]+)\/vip$/))) {
      check(typeof b.vip === 'boolean','请选择 VIP 状态');
      check(run('UPDATE users SET vip=? WHERE id=? AND closed=0',Number(b.vip),match[1]).changes,'用户不存在',404);
      audit('admin',b.vip?'开通 VIP':'取消 VIP',match[1],'更新免保资格',now);
    } else if ((match = path.match(/^\/api\/admin\/deposits\/([^/]+)\/(refund|forfeit)$/))) {
      app.manualDeposit(match[1],match[2],text(b.reason,'处理原因',500),now);
    } else if ((match = path.match(/^\/api\/admin\/orders\/([^/]+)\/offline$/))) {
      app.pay(match[1],'admin',text(b.reason,'到账说明',500),now);
    } else if ((match = path.match(/^\/api\/admin\/consignments\/([^/]+)\/status$/))) {
      check(['新提交','审核中','已上拍','已结算','已退回'].includes(b.status),'送拍状态无效');
      const item = one('SELECT * FROM consignments WHERE id=?',match[1]);
      check(item,'未找到送拍记录',404);
      check(!one('SELECT 1 FROM consignment_settlements WHERE consignmentId=?',item.id),
        '该委托已有核算单，结算信息已锁定',409,'SETTLEMENT_LOCKED');
      check(b.status !== '已结算' || Object.hasOwn(b,'settlement'),
        '登记已结算时请提供核算明细',400,'SETTLEMENT_REQUIRED');
      run('UPDATE consignments SET status=? WHERE id=?',b.status,item.id);
      if (Object.hasOwn(b,'settlement')) {
        const s = b.settlement;
        check(b.status === '已结算' && s && typeof s === 'object' && !Array.isArray(s),
          '核算明细只能随已结算状态提交');
        const hammer = toFen(s.hammer,'成交总额');
        const commission = toFen(s.commission,'佣金金额');
        const expenses = toFen(s.expenses,'其他费用');
        const net = hammer - commission - expenses;
        check(hammer > 0 && net >= 0,'成交总额须大于零，佣金与费用合计不能超过成交总额');
        const reference = text(s.reference,'核算单号',100);
        const note = s.note === undefined ? '' : s.note;
        check(typeof note === 'string' && note.trim().length <= 500,'备注最多 500 字');
        check(!one('SELECT 1 FROM consignment_settlements WHERE reference=?',reference),
          '核算单号已使用',409,'REFERENCE_USED');
        run('INSERT INTO consignment_settlements VALUES(?,?,?,?,?,?,?,?)',
          item.id,hammer,commission,expenses,net,reference,note.trim(),now);
        audit('admin','登记委托核算单',item.userId,item.id + ' · ' + reference + ' · 仅核算，未打款',now);
        notify(item.userId,'settlement-'+item.id,'《'+item.title+'》已生成拍后核算单，未发生实际打款。',now);
        return {ok:true};
      }
      audit('admin','处理送拍',item.userId,item.id + ' · ' + b.status,now);
      notify(item.userId,'consign-'+item.id+'-'+now,'《'+item.title+'》送拍状态更新为'+b.status+'。',now);
    } else throw new ApiError('管理接口不存在',404);
    return {ok:true};
  }
  return admin;
}
