# 本地接口契约 · v1
本机地址为 `http://127.0.0.1:8796`。时间戳为 Unix 毫秒，竞价、运费与保证金按整数元传递，订单金额含佣金且最多两位小数。佣金 commission 用百分数，如 5 表示 5%。ID 一律使用字符串。成功直接返回 JSON 对象，写入通常返回 `{"ok":true}`，失败返回非 2xx 和 `{"error":"中文提示","code":"..."}`。写操作为 POST，需带 `Content-Type: application/json`，请求体上限 1,600,000 字节。登录后带 `Authorization: Bearer <token>`。演示令牌有效 24 小时。

## 买家与公开接口
- POST /api/demo/login {role:"buyer"|"vip"|"new"|"admin"} -> {token}，buyer 已签约已交保，vip 已签约免保，new 空白账户，仅演示模式可切换。
- GET /api/catalog -> {now,session,lots,steps,agreement,version}。session={id,title,subtitle,description,address,lat,lng,startAt,endAt,deposit,commission,interval,notice,disclaimer,views}，interval 秒。steps=[[0,5],[200,10],...]。只有一个当前专场。
- lot={id,no,title,image,images,video,description,spec,weight,startPrice,price,nextPrice,step,shipping,views,bidCount,endAt,extended,status,leader}。no 如 "001"，spec 如 "52 × 32 × 9 mm"，weight 如 "36.2 g"。images 为 URL 数组，leader 匿名号牌字符串如 "08号" 或 null。status=live|sold|unsold|withdrawn|upcoming。
- GET /api/lots/:id -> {now,lot,bids,mine}，bids 最新在前 [{id,plate,price,at}]，mine={leading,limit,following}。仅本人有效且尚有未用额度的代理返回 limit，其余为 null。首次读取增加浏览并记录买家足迹，刷新时用 `?poll=1` 跳过计数。目录与详情支持匿名 GET。
- POST /api/lots/:id/bid {type:"live"|"proxy",amount,requestId}，POST /api/lots/:id/cancel {}，POST /api/lots/:id/follow {following:true|false}。requestId 须为 1 至 128 字符，每次新出价应生成新值，网络重试时保持原参数和请求号。相同请求重放返回 `{"ok":true,"replayed":true}`。写后重新获取详情。
- GET /api/me -> {user,deposits,orders,favorites,history,consignments,notifications}，user={id,nickname,phone,email,address,realName,verified,signed,vip,payout}，favorites 和 history 为 lotId 数组。POST /api/profile {nickname,realName,phone,email,address,payout} 演示认证，POST /api/sign {signature:"data:image/png;base64,...",version}，POST /api/deposit {agreed:true}，POST /api/orders/:id/pay {}，POST /api/consignments {title,description,phone}，POST /api/account/close {}。
- deposit={id,userId,sessionId,amount,status,at} status=frozen|refunding|refunded|forfeited。order={id,userId,sessionId,lotId,title,amount,status,at,dueAt} status=pending|paid|closed|offline。consignment={id,userId,title,description,phone,status,at} status=新提交|审核中|已上拍|已结算|已退回。notification={id,userId,message,at}。
- 当前专场为 jade-01，上一场账单为 jade-00。交保资格按 userId、sessionId 和 frozen 共同判断。profile 可部分更新，首次保存需补齐姓名、11 位手机号、地址和邮箱。已实名用户不能直接改名，收款账号仅限有委托记录的用户。协议版本变化须重签，签名须为 PNG 数据 URL。所有实名、支付与退款操作均在本地模拟。

## 管理接口

- GET /api/admin -> {now,session,lots,steps,version,agreement,users,deposits,orders,ledger,audit,consignments,notifications,proxies}。ledger=[{id,depositId,userId,sessionId,amount,type,at,reason}]，audit=[{id,actor,action,at,reason,userId}]，proxies=[{lotId,userId,limit,at}]。台账 type 为 deposit 收取、auto 自动原路退、manual 手动退、forfeit 违约没收，金额均为正值。user 另带 closed 标记，列表只含未注销买家。
- POST /api/admin/session {title,deposit,commission,interval,notice,disclaimer,steps,agreement,version} 可传部分字段。POST /api/admin/lots {title,image,startPrice,spec,weight,shipping,description} 新增。POST /api/admin/lots/:id/withdraw {reason}；POST /api/admin/users/:id/vip {vip:true|false}；POST /api/admin/deposits/:id/refund {reason} 或 /forfeit {reason}；POST /api/admin/orders/:id/offline {reason}；POST /api/admin/consignments/:id/status {status}。
- 图片 /assets/jade-1.jpg 至 /assets/jade-8.jpg 依次为白玉平安扣、碧玉手镯、青白玉山水牌、白玉莲花、糖玉瑞兽、墨玉牌、青玉圆珠手串、黄玉如意。/assets/hero.jpg 为专场横幅。专场名「玉见山河 · 和田玉专场」，建议初始第一件距结束 6 小时，前四件有模拟出价，留空白拍品可走首次出价。首件起拍 5000。
- 专场另支持 subtitle、address、description。interval 须为 30 至 86400 秒整数，deposit 正整数，commission 为 0 至 100 且最多两位小数。steps 从 0 起逐档递增，最多 64 档。更新正文需使用全新版本号。新增拍品可另附 images 数组（1 至 8 张）和 video。媒体地址支持 /assets/ 下路径或 HTTPS。新增成功另返回 id。
- 人工退款、没收、线下到账、撤拍的 reason 必填，最多 500 字。全场结束后，全部订单已支付且至少有一笔线下到账时可手退。存在超时关闭且无待付订单时才可没收。管理端需登录 admin 角色。

### 委托核算单

管理员通过 `POST /api/admin/consignments/:id/status` 提交核算单，示例如下。

```json
{
  "status": "已结算",
  "settlement": {
    "hammer": 1000.29,
    "commission": 50.01,
    "expenses": 20,
    "reference": "SY-2026-0001",
    "note": "本地核算示例，未打款"
  }
}
```

- `hammer` 为成交总额，必须大于零。`commission` 为佣金金额，`expenses` 为其他费用，均不得为负。三个金额必填，按元传数字，最多两位小数。后端使用整数分计算 `net`，本例为 930.28 元。净额不得小于零。
- `reference` 为唯一核算单号，1 至 100 字。`note` 选填，最多 500 字。`at` 取服务器时间。个人 `GET /api/me` 仅本人对应委托可见核算单，`GET /api/admin` 可查询所有委托。返回的 `consignments` 每条另带 `settlement`，值为 `null` 或 `{hammer,commission,expenses,net,reference,note,at}`。
- 新提交“已结算”时必须附带核算明细，缺少明细返回 400 SETTLEMENT_REQUIRED。历史无明细的已结算记录仍可补录一次。其他状态禁止附带核算明细。生成后锁定进度与核算单。核算记录不触发实际转账，不能作为付款回执。

## 常见错误

| HTTP | code | 客户端处理 |
| --- | --- | --- |
| 400 | INVALID、BAD_STEP | 检查必填字段、格式与阶梯 |
| 401 | UNAUTHORIZED | 重新登录，核对写入结果后再重试 |
| 403 | FORBIDDEN、PROFILE_REQUIRED、SIGN_REQUIRED、DEPOSIT_REQUIRED | 核对权限或跳转参拍登记 |
| 404 | NOT_FOUND 或 INVALID | 当前资源不存在或无权查看 |
| 409 | STALE_PRICE、ENDED、LEADING、REPLAY_CONFLICT、ALREADY_PROCESSED、LOCK_BUSY 或 INVALID | 刷新状态，确认后再发起符合规则的新操作 |
| 409 | SETTLEMENT_LOCKED、REFERENCE_USED | 已有核算单无法覆盖，核算单号必须唯一 |
| 413、415 | INVALID | 缩小请求体或使用 JSON 请求头 |
| 503 | REDIS_REQUIRED、REDIS_UNAVAILABLE、PAYMENT_DISABLED、NOT_CONFIGURED | 暂停提交并检查环境与依赖 |
