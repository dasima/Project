import { randomUUID } from 'node:crypto';
import { check } from './bidding.mjs';
import { CURRENT, HOUR } from './fixtures.mjs';

export function settlement(app) {
  const { run, all, one, audit, notify, demo } = app;
  const entries = (userId, sessionId) => all('SELECT * FROM orders WHERE userId=? AND sessionId=?',userId,sessionId);

  function acceptDeposit(userId, sessionId, amount, at, {notice,disclaimer}) {
    const id = 'D' + randomUUID();
    run('INSERT INTO consents(userId,sessionId,notice,disclaimer,at) VALUES(?,?,?,?,?)',userId,sessionId,notice,disclaimer,at);
    run("INSERT INTO deposits VALUES(?,?,?,?,'frozen',?)",id,userId,sessionId,amount,at);
    run("INSERT INTO ledger(depositId,userId,sessionId,amount,type,reason,at) VALUES(?,?,?,?,'deposit','模拟缴纳',?)",
      id,userId,sessionId,amount,at);
    return id;
  }

  // A conditional write claims the only permitted transition from frozen.
  // No real transfer is made here. The demo's provider acknowledgement and
  // journal entry commit together. Live payments need an outbox and callbacks.
  function processDeposit(d, type, reason, at) {
    check(demo,'未接入真实支付渠道',503,'PAYMENT_DISABLED');
    const {id,userId,sessionId,amount} = d;
    check(one('SELECT done FROM sessions WHERE id=?',sessionId)?.done,'全场结束后方可处理保证金',409);
    const forfeited = type === 'forfeit';
    const result = run("UPDATE deposits SET status=? WHERE id=? AND status='frozen'",forfeited?'forfeited':'refunding',id);
    check(result.changes === 1,'该保证金已处理，请勿重复操作',409,'ALREADY_PROCESSED');
    run('INSERT INTO ledger(depositId,userId,sessionId,amount,type,reason,at) VALUES(?,?,?,?,?,?,?)',
      id,userId,sessionId,amount,type,reason,at);
    if (!forfeited) run("UPDATE deposits SET status='refunded' WHERE id=? AND status='refunding'",id);
    const label = {auto:'自动原路退回', manual:'手动原路退回',forfeit:'违约扣除'}[type];
    audit(type === 'auto' ? 'system' : 'admin','保证金' + label,userId,id + ' · ' + reason,at);
    notify(userId,'deposit-' + id,`专场 ${sessionId} 保证金 ¥${amount} 已${label}（模拟）。`,at);
  }

  function reconcile(sessionId, userId, now) {
    if (!demo || !one('SELECT done FROM sessions WHERE id=?',sessionId)?.done) return;
    const d = one("SELECT * FROM deposits WHERE userId=? AND sessionId=? AND status='frozen'",userId,sessionId);
    if (!d) return;
    const orders = entries(userId,sessionId);
    if (orders.every(o => o.status === 'paid')) {
      processDeposit(d,'auto',orders.length ? '全场中拍订单已在线付清' : '全场未中拍',now);
    }
  }

  function manualDeposit(id, operation, reason, now) {
    const d = one('SELECT * FROM deposits WHERE id=?',id);
    check(d,'保证金记录不存在',404);
    const orders = entries(d.userId,d.sessionId);
    if (operation === 'refund') {
      check(orders.some(o => o.status === 'offline') && orders.every(o => ['paid','offline'].includes(o.status)),
        '需核实线下到账，且本场全部订单均已付清',409);
      processDeposit(d,'manual',reason,now);
    } else {
      check(orders.some(o => o.status === 'closed') && !orders.some(o => o.status === 'pending'),
        '仅可处理存在逾期关闭且无待付订单的保证金',409);
      processDeposit(d,'forfeit',reason,now);
    }
  }

  function pay(id, actor, reason, now) {
    check(demo,'未接入真实支付渠道',503,'PAYMENT_DISABLED');
    const offline = actor === 'admin';
    const order = one('SELECT * FROM orders WHERE id=?',id);
    check(order && (offline || order.userId === actor),'订单不存在',404);
    if (offline) {
      check(['pending','closed'].includes(order.status),'该订单已完成付款',409);
      check(!one("SELECT 1 FROM deposits WHERE sessionId=? AND userId=? AND status='forfeited'",order.sessionId,order.userId),
        '保证金已扣除，请先联系财务复核',409);
    } else {
      if (order.status === 'paid') return;
      check(order.status === 'pending' && now < order.dueAt,'订单已关闭或已线下支付',409);
    }
    run('UPDATE orders SET status=? WHERE id=?',offline ? 'offline' : 'paid',id);
    audit(actor,offline ? '确认线下到账' : '模拟线上付款',order.userId,id + ' · ' + reason,now);
    notify(order.userId,'paid-' + id,`《${order.title}》订单已${offline ? '确认线下到账' : '完成模拟支付'}。`,now);
    if (!offline) reconcile(order.sessionId,order.userId,now);
  }

  function closeLot(lot, session) {
    run("UPDATE lots SET status=? WHERE id=? AND status='live'",lot.leader?'sold':'unsold',lot.id);
    if (!lot.leader) return;
    const {title,shipping} = JSON.parse(lot.details);
    // Commission is configured in percentage points. Round once to fen.
    const commissionFen = Math.round(lot.price * Math.round(session.commission * 100) / 100);
    const amount = ((lot.price + shipping) * 100 + commissionFen) / 100;
    const id = 'O' + randomUUID();
    run("INSERT INTO orders VALUES(?,?,?,?,?,?,?,?,'pending')",id,lot.leader,lot.sessionId,lot.id,title,amount,lot.endAt,lot.endAt+72*HOUR);
    notify(lot.leader,'won-' + id,`您已拍得《${title}》，应付 ¥${amount}（含佣金和运费），请于结拍后 72 小时内支付。`,lot.endAt);
  }

  function tick(now) {
    const {session} = app.config();
    const due = all("SELECT * FROM lots WHERE sessionId=? AND status='live' AND endAt<=? ORDER BY seq",CURRENT,now+300000);
    for (const lot of due) {
      if (lot.endAt <= now) closeLot(lot,session);
      else if (!lot.warned) {
        const users = all('SELECT userId FROM follows WHERE lotId=? UNION SELECT userId FROM bids WHERE lotId=?',lot.id,lot.id);
        for (const {userId} of users) {
          notify(userId,'closing-' + lot.id,'《' + JSON.parse(lot.details).title + '》将在 5 分钟内结拍，请留意最新倒计时。',now);
        }
        run('UPDATE lots SET warned=1 WHERE id=?',lot.id);
      }
    }
    if (!one('SELECT 1 FROM lots WHERE sessionId=? AND (status=? OR status=?)',CURRENT,'live','upcoming')) {
      const changed = run('UPDATE sessions SET done=1 WHERE id=? AND done=0',CURRENT);
      if (changed.changes) {
        for (const d of all("SELECT userId FROM deposits WHERE sessionId=? AND status='frozen'",CURRENT)) {
          reconcile(CURRENT,d.userId,now);
        }
      }
    }
    for (const o of all("SELECT * FROM orders WHERE status='pending' AND at<=?",now-48*HOUR)) {
      if (now >= o.dueAt) {
        run("UPDATE orders SET status='closed' WHERE id=?",o.id);
        notify('admin','expired-'+o.id,`订单 ${o.id} 已超时关闭，请联系买家核实履约情况。`,now);
        notify(o.userId,'closed-'+o.id,'《' + o.title + '》订单已超时关闭，请联系客服。',now);
      } else {
        // A restart in hour 71 should deliver the most current reminder only.
        const h = now >= o.at+71*HOUR ? 71 : 48;
        notify(o.userId,'due-'+h+'-'+o.id,`《${o.title}》结拍已满 ${h} 小时，请于 72 小时内付款。`,now);
      }
    }
  }
  return {acceptDeposit,manualDeposit,pay,tick};
}
