import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { CURRENT, HOUR, seedAuctions } from './fixtures.mjs';
import { ApiError, check, compete, stepAt } from './bidding.mjs';
import { adminActions } from './admin.mjs';
import { settlement } from './settlement.mjs';
import { withLock } from './lock.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const text = (value, label, max = 120) => {
  check(typeof value === 'string' && value.trim() && value.trim().length <= max, label + '不能为空且不能超过 ' + max + ' 字');
  return value.trim();
};
const validPhone = s => /^1\d{10}$/.test(s);
const stringIds = rows => rows.map(r => ({...r,id:String(r.id)}));

export function openAuction({filename=':memory:',clock=Date.now,demo=true,redisUrl=''}={}) {
  if (filename !== ':memory:') mkdirSync(dirname(filename),{recursive:true});
  const db = new DatabaseSync(filename);
  db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
  // Cached statements for repeated timer, read and write queries. SQL strings
  // are source literals and column names from fixed allowlists only.
  const statements = new Map();
  function statement(q) {
    if (!statements.has(q)) statements.set(q,db.prepare(q));
    return statements.get(q);
  }
  const run = (q,...args) => statement(q).run(...args);
  const all = (q,...args) => statement(q).all(...args);
  const one = (q,...args) => statement(q).get(...args);
  const audit = (actor,action,userId,reason,at) =>
    run('INSERT INTO audit(actor,action,userId,reason,at) VALUES(?,?,?,?,?)',actor,action,userId,reason,at);
  const notify = (userId,event,message,at) =>
    run('INSERT OR IGNORE INTO notifications(userId,event,message,at) VALUES(?,?,?,?)',userId,event,message,at);
  const config = () => {
    const row = one('SELECT config FROM sessions WHERE id=?',CURRENT);
    check(row,'未配置正式专场，服务保持关闭',503,'NOT_CONFIGURED');
    return JSON.parse(row.config);
  };
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn(clock());
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function getLot(id) {
    const lot = one('SELECT * FROM lots WHERE id=? AND sessionId=?',id,CURRENT);
    check(lot,'拍品不存在',404,'NOT_FOUND');
    return lot;
  }
  function appendBid(lotId,userId,price,at) {
    let plate = one('SELECT plate FROM plates WHERE sessionId=? AND userId=?',CURRENT,userId)?.plate;
    if (!plate) {
      for (let i=0; ; i++) {
        plate = String(randomInt(1, i<10 ? 100 : 1000000)).padStart(2,'0')+'号';
        if (run('INSERT OR IGNORE INTO plates VALUES(?,?,?)',CURRENT,userId,plate).changes) break;
      }
    }
    run('INSERT INTO bids(lotId,userId,plate,price,at) VALUES(?,?,?,?,?)',lotId,userId,plate,price,at);
  }
  const app = {db,run,one,all,config,tx,audit,notify,appendBid,getLot,text,demo,redisUrl};
  Object.assign(app,settlement(app));
  const admin = adminActions(app);
  if (demo) tx(now => {
    if (!one('SELECT 1 FROM sessions WHERE id=?',CURRENT)) seedAuctions(app,now);
    app.tick(now);
  });

  function login(role,now) {
    check(demo,'演示登录已关闭',403);
    check(['buyer','vip','new','admin'].includes(role),'演示身份无效');
    check(role === 'admin' || one('SELECT id FROM users WHERE id=? AND closed=0',role),'账号已注销',403);
    const token = randomBytes(32).toString('base64url');
    run('DELETE FROM tokens WHERE expires<=?',now);
    run('INSERT INTO tokens VALUES(?,?,?,1)',hash(token),role,now+24*HOUR);
    return {token};
  }
  function identify(token,now) {
    if (!token) return null;
    const row = one('SELECT userId FROM tokens WHERE hash=? AND expires>? AND demo=?',hash(token),now,Number(demo));
    check(row,'请重新登录',401,'UNAUTHORIZED');
    return row.userId;
  }
  function user(id) {
    const u = one('SELECT * FROM users WHERE id=? AND closed=0',id);
    check(u,'请登录买家账号',401,'UNAUTHORIZED');
    const signed = !!one('SELECT 1 FROM signatures WHERE userId=? AND version=? AND realName=?',id,config().version,u.realName);
    return {...u,closed:!!u.closed,vip:!!u.vip,verified:!!u.realName,signed};
  }
  function signedUser(id,requireSigned=true) {
    const u = user(id);
    check(u.verified && u.phone && u.address && u.email,'请先实名认证并完善联系信息',403,'PROFILE_REQUIRED');
    check(!requireSigned || u.signed,'请阅读并签署最新版交易协议',403,'SIGN_REQUIRED');
    return u;
  }

  // Public projections use a strict allowlist. Internal leader IDs, ceilings,
  // timestamps of private bids and request IDs never enter public responses.
  function publicLot(l,steps) {
    const {id,price,views,status,endAt} = l;
    const step = stepAt(price,steps);
    const leader = one('SELECT plate FROM plates WHERE sessionId=? AND userId=?',CURRENT,l.leader)?.plate ?? null;
    const bidCount = one('SELECT COUNT(*) AS n FROM bids WHERE lotId=?',id).n;
    return {...JSON.parse(l.details),id,no:String(l.seq).padStart(3,'0'),price,views,status,endAt,step,leader,
      bidCount,extended:Boolean(l.extended),nextPrice:l.leader ? price+step : price};
  }
  function catalog(now) {
    const c = config();
    const lots = all('SELECT * FROM lots WHERE sessionId=? ORDER BY seq',CURRENT).map(l=>publicLot(l,c.steps));
    c.session.views = lots.reduce((sum,l)=>sum+l.views,0);
    c.session.endAt = lots.filter(l=>l.status !== 'withdrawn').at(-1)?.endAt ?? now;
    return {now,...c,lots};
  }
  function detail(id,actor,poll,now) {
    const l = getLot(id);
    if (!poll) {
      run('UPDATE lots SET views=views+1 WHERE id=? AND sessionId=?',id,CURRENT);
      l.views++;
      if (actor && actor !== 'admin') run('INSERT OR REPLACE INTO visits VALUES(?,?,?)',actor,id,now);
    }
    const bids = stringIds(all('SELECT id,plate,price,at FROM bids WHERE lotId=? ORDER BY id DESC',id));
    const leading = Boolean(actor && l.leader === actor && l.status !== 'withdrawn');
    const following = !!one('SELECT 1 FROM follows WHERE userId=? AND lotId=?',actor,id);
    const limit = leading && l.status === 'live' && l.ceiling > l.price ? l.ceiling : null;
    return {now,lot:publicLot(l,config().steps),bids,mine:{leading,limit,following}};
  }
  function consignments(owner) {
    const filter = owner === undefined ? '' : ' WHERE c.userId=?';
    return all(`SELECT c.*,s.hammerFen,s.commissionFen,s.expensesFen,s.netFen,s.reference,s.note,s.at AS settledAt
      FROM consignments c LEFT JOIN consignment_settlements s ON s.consignmentId=c.id` + filter +
      ' ORDER BY c.at DESC',...(owner === undefined ? [] : [owner])).map(
      ({hammerFen,commissionFen,expensesFen,netFen,reference,note,settledAt,...c}) => ({
        ...c, settlement:reference ? {hammer:hammerFen/100,commission:commissionFen/100,
          expenses:expensesFen/100,net:netFen/100,reference,note,at:settledAt} : null
      }));
  }
  function dashboard(now) {
    const users = all('SELECT id FROM users WHERE closed=0').map(({id})=>user(id));
    const proxies = all("SELECT id AS lotId,leader AS userId,ceiling AS 'limit',proxyAt AS at FROM lots WHERE sessionId=? AND status='live' AND ceiling>price",CURRENT);
    return {...catalog(now),users,proxies,
      orders:all('SELECT * FROM orders ORDER BY at DESC'),deposits:all('SELECT * FROM deposits ORDER BY at DESC'),
      ledger:stringIds(all('SELECT * FROM ledger ORDER BY at DESC,id DESC')),
      audit:stringIds(all('SELECT * FROM audit ORDER BY at DESC,id DESC')),
      consignments:consignments(),
      notifications:stringIds(all('SELECT id,userId,message,at FROM notifications ORDER BY at DESC,id DESC'))};
  }
  function me(id) {
    return {user:user(id),deposits:all('SELECT * FROM deposits WHERE userId=? ORDER BY at DESC',id),
      orders:all('SELECT * FROM orders WHERE userId=? ORDER BY at DESC',id),
      favorites:all('SELECT lotId FROM follows WHERE userId=? ORDER BY at DESC',id).map(x=>x.lotId),
      history:all('SELECT lotId FROM visits WHERE userId=? ORDER BY at DESC',id).map(x=>x.lotId),
      consignments:consignments(id),
      notifications:stringIds(all('SELECT id,userId,message,at FROM notifications WHERE userId=? ORDER BY at DESC,id DESC',id))};
  }

  function bid(l,id,b,now) {
    const request = text(b.requestId,'请求号',128);
    const previous = one('SELECT * FROM requests WHERE userId=? AND requestId=?',id,request);
    if (previous) {
      check(previous.lotId === l.id && previous.kind === b.type && previous.amount === b.amount,'请求号已用于其他出价',409,'REPLAY_CONFLICT');
      return {ok:true,replayed:true};
    }
    const {session,steps} = config();
    check(l.status === 'live' && now < l.endAt && now >= session.startAt,'拍品不在竞价时段',409,'ENDED');
    const u = signedUser(id);
    check(u.vip || one("SELECT 1 FROM deposits WHERE userId=? AND sessionId=? AND status='frozen'",id,CURRENT),
      '请先缴纳本场保证金',403,'DEPOSIT_REQUIRED');
    const result = compete(l,id,b.type,b.amount,steps);
    run('INSERT INTO requests(userId,requestId,lotId,kind,amount,at) VALUES(?,?,?,?,?,?)',id,request,l.id,b.type,b.amount,now);
    for (const [bidder,price] of result.rows) appendBid(l.id,bidder,price,now);
    run('UPDATE lots SET leader=?,price=?,ceiling=?,proxyAt=? WHERE id=?',
      result.leader,result.price,result.ceiling,result.leader === id ? now : l.proxyAt,l.id);
    if (!l.extended && l.endAt-now <= 10000) {
      run("UPDATE lots SET endAt=endAt+30000 WHERE sessionId=? AND seq>=? AND status IN ('live','withdrawn','upcoming')",CURRENT,l.seq);
      run('UPDATE lots SET extended=1 WHERE id=?',l.id);
    }
    if (l.leader && l.leader !== result.leader) {
      notify(l.leader,'outbid-'+l.id+'-'+one('SELECT MAX(id) AS id FROM bids WHERE lotId=?',l.id).id,
        '您在《'+JSON.parse(l.details).title+'》的出价已被超越。',now);
    }
    return {ok:true};
  }
  function updateProfile(id,b,now) {
    check(demo,'未配置正式实名核验服务',503);
    const u = user(id);
    const name = text(b.realName ?? u.realName,'姓名',40);
    check(!u.realName || name === u.realName,'已实名的姓名不能直接修改');
    const nickname = text(b.nickname ?? u.nickname,'昵称',40);
    const phone = text(b.phone ?? u.phone,'手机号',20);
    const email = text(b.email ?? u.email,'邮箱',150);
    const address = text(b.address ?? u.address,'地址',250);
    const payout = b.payout ? text(b.payout,'收款账号',120) : b.payout === '' ? '' : u.payout;
    check(!payout || one('SELECT 1 FROM consignments WHERE userId=?',id),'仅委托方可填写收款账号');
    check(validPhone(phone),'请输入 11 位手机号');
    check(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),'请检查电子邮箱');
    run('UPDATE users SET nickname=?,realName=?,phone=?,email=?,address=?,payout=? WHERE id=?',nickname,name,phone,email,address,payout,id);
    audit(id,'更新个人资料',id,'演示实名及联系资料',now);
  }
  function closeAccount(id,now) {
    check(!one("SELECT 1 FROM deposits WHERE userId=? AND status IN ('frozen','refunding')",id) &&
      !one("SELECT 1 FROM orders WHERE userId=? AND status='pending'",id) &&
      !one("SELECT 1 FROM lots WHERE leader=? AND status='live'",id) &&
      !one("SELECT 1 FROM consignments WHERE userId=? AND status NOT IN ('已退回','已结算')",id),
      '存在未完成交易、委托或保证金，请处理后再注销',409);
    run("UPDATE users SET nickname='已注销', realName='', phone='', address='', email='', payout='', closed=1 WHERE id=?",id);
    run('DELETE FROM tokens WHERE userId=?',id);
    run('DELETE FROM visits WHERE userId=?',id);
    run('DELETE FROM follows WHERE userId=?',id);
    audit(id,'注销账户',id,'撤销登录，清除个人资料及关注足迹，保留必要交易凭证',now);
  }

  function buyer(path,id,b,now) {
    let m;
    if ((m=path.match(/^\/api\/lots\/([^/]+)\/(bid|follow|cancel)$/))) {
      const l = getLot(m[1]);
      if (m[2]==='bid') return bid(l,id,b,now);
      if (m[2]==='cancel') {
        check(l.status === 'live' && now < l.endAt && l.leader === id && l.ceiling > l.price,'无可撤销的代理额度',409);
        run('UPDATE lots SET ceiling=price WHERE id=?',l.id);
        audit(id,'取消代理价',id,'LOT '+l.seq+' · 保留已公开价格',now);
      } else {
        check(typeof b.following === 'boolean','请指定关注状态');
        if (b.following) run('INSERT OR REPLACE INTO follows VALUES(?,?,?)',id,l.id,now);
        else run('DELETE FROM follows WHERE userId=? AND lotId=?',id,l.id);
      }
    } else if (path === '/api/profile') updateProfile(id,b,now);
    else if (path === '/api/account/close') closeAccount(id,now);
    else if (path === '/api/sign') {
      const u = signedUser(id,false);
      check(b.version === config().version,'协议已更新，请重新阅读',409);
      check(typeof b.signature === 'string' && b.signature.length <= 1500000 &&
        /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(b.signature),'请提交手写 PNG 签名');
      const bytes = Buffer.from(b.signature.split(',')[1],'base64');
      check(bytes.length >= 60 && bytes.subarray(12,16).toString() === 'IHDR' &&
        bytes.subarray(-8,-4).toString() === 'IEND' && bytes.includes(Buffer.from('IDAT')),'签名图片不完整');
      const inserted = run('INSERT OR IGNORE INTO signatures(userId,version,realName,signature,at) VALUES(?,?,?,?,?)',
        id,b.version,u.realName,b.signature,now);
      if (inserted.changes) audit(id,'签署协议',id,'交易协议 '+b.version,now);
    } else if (path === '/api/deposit') {
      check(demo,'未接入真实支付渠道',503);
      const u = signedUser(id);
      check(!u.vip,'VIP 无需缴纳保证金');
      check(b.agreed === true,'请先勾选本场须知与免责声明');
      check(!one('SELECT done FROM sessions WHERE id=?',CURRENT).done,'该场已结束',409);
      const {session} = config();
      if (!one('SELECT id FROM deposits WHERE userId=? AND sessionId=?',id,CURRENT)) {
        const ref = app.acceptDeposit(id,CURRENT,session.deposit,now,session);
        audit(id,'确认专场须知并模拟缴纳保证金',id,CURRENT+' · '+ref,now);
      }
    } else if ((m=path.match(/^\/api\/orders\/([^/]+)\/pay$/))) app.pay(m[1],id,'演示支付',now);
    else if (path === '/api/consignments') {
      check(!Object.hasOwn(b,'settlement') && !Object.hasOwn(b,'status'),'送拍申请不能指定状态或核算金额');
      const title = text(b.title,'名称',100);
      const description = text(b.description,'送拍说明',3000);
      check(typeof b.phone === 'string' && validPhone(b.phone),'请填写 11 位手机号');
      run("INSERT INTO consignments VALUES(?,?,?,?,?,'新提交',?)",'C'+randomUUID(),id,title,description,b.phone,now);
      audit(id,'提交送拍',id,title,now);
    } else throw new ApiError('接口不存在',404);
    return {ok:true};
  }

  async function request(method,url,body={},token='') {
    const {pathname:path,searchParams} = new URL(url,'http://localhost');
    const write = method === 'POST';
    check(write || method === 'GET','方法不支持',405);
    check(body && typeof body === 'object' && !Array.isArray(body),'需要 JSON 对象');
    if (path === '/api/demo/login' && write) return tx(now=>login(body.role,now));
    const action = () => tx(now=>{
      const actor = identify(token,now);
      const management = path === '/api/admin' || path.startsWith('/api/admin/');
      if (management) check(actor === 'admin','需要管理员权限',403,'FORBIDDEN');
      if (write || path === '/api/me') check(actor && (management || actor !== 'admin'),'请登录买家账号',401,'UNAUTHORIZED');
      app.tick(now);
      if (write) return management ? admin(path,body,now) : buyer(path,actor,body,now);
      if (path === '/api/catalog') return catalog(now);
      if (path === '/api/me') return me(actor);
      if (path === '/api/admin') return dashboard(now);
      const match = path.match(/^\/api\/lots\/([^/]+)$/);
      if (match) return detail(match[1],actor,searchParams.get('poll') === '1',now);
      throw new ApiError('接口不存在',404);
    });
    if (write && /\/(bid|cancel|withdraw|session)$/.test(path)) {
      return withLock(app,'suye:session:'+CURRENT,action);
    }
    return action();
  }
  return {...app,request,advance:()=>tx(app.tick),close:()=>db.close()};
}
