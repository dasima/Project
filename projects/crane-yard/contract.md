# 仿真服务接口 V1

本地服务默认在 http://127.0.0.1:18796 提供页面和同源 JSON API。GET /api/state 读取状态，POST /api/action 提交 JSON 指令，成功均直接返回下述状态对象。失败返回 4xx 和 `{error:"中文原因"}`。所有时间均为带时区 ISO 8601 字符串，未发生为 null，数量为吨。无真机或第三方接口。建议每 2 秒重新获取状态。

## 状态对象

- `now, role, roles, user, revision, simulation:true`。roles 为中文字符串数组，按系统管理员、生产调度员、远程操作员、设备维护人员、管理人员排序。默认系统管理员，user 为模拟人名，role 是当前角色，按浏览器会话隔离。
- `piles[]` 为 `{id,name,area,material,stock,capacity,min,max,enabled,warning,updatedAt}`。id 依次 A1 A2 A3 B1 B2 B3，area 为 A区 或 B区，material 是中文名，warning 为 ''、低于下限、超过上限。A1 和 B1 同料，A2 和 B2 同料，A3 和 B3 同料。
- `materials[]` 为 `{id,name,spec,unit,enabled}`，unit 为 t。
- `cranes[]` 为 `{id,name,status,x,z,mode,owner,progress,taskId,capacity,load,speed,direction,grab,online,limit,positioning,weighing,video,drive,locked,camera,fault}`。id 为 C01/C02。x,z 为 0～1，progress 为 0～100，capacity 为单斗吨数，speed 为 m/s。mode 为 现场/远程/半自动/自动，owner 为 现场/远程，status 为 运行中/空闲/故障/待机/检修/急停。online、positioning、weighing、video、drive 为 true 表示正常。limit、locked 为 true 表示禁止。fault 为 '' 或故障名。camera 是摄像机名。无任务时 taskId 为 ''。
- `tasks[]` 为 `{id,type,from,to,material,quantity,actual,priority,planAt,createdAt,startedAt,endedAt,status,craneId,progress,order,runSeconds,waitSeconds,reason,history,recommendations}`。from、to 均为料堆 id。优先级 高/中/低。状态为 排队中/已派发/已接收/执行中/已暂停/已完成/已取消/异常结束。未派发 craneId 为空串。order 升序为排队顺序。history 为 `[{time,user,text}]`，时间升序。recommendations 为每台车的 `[{craneId,ok,reason}]`，推荐在前，仅排队中提供。任务数组按活动、排队、终态排列。
- `alarms[]` 为 `{id,title,category,level,craneId,pileId,area,time,status,impact,advice,assignee,ackAt,closedAt,history}`，从新到旧。level 为 提示/一般/重要/紧急。status 为 待确认/处理中/已复归/已关闭。history 同任务。craneId/pileId 可为空串。
- `ledger[]` 为 `{id,time,type,pileId,material,delta,before,after,taskId,user,note}`，从新到旧。每次转堆两条记录，负数为转出。
- `logs[]` 为 `{id,time,user,role,action,target,result,detail}`，从新到旧。action 是中文动作，result 为 成功/拒绝/超时。
- `segments[]` 为 `{craneId,status,start,end,taskId}`，end 已截到当前时间。status 为 运行中/空闲/待机/故障/检修/急停。按区间交集统计时长。
- `snapshots[]` 为 `{time,cranes,piles}`，时间升序，仅含场景字段，含最近状态。

## 提交指令

每行首词是 action 字符串，其后是同一 JSON 的其余字段。建议所有变更均传 `confirm:true`。关键动作必须传。可选 `revision` 为当前版本，过期返回 409。只有管理员具备所有操作权限，所有角色均可查看及切换演示身份。

- `role` role 为上述中文角色名。
- `createTask` type（取料/转运/落料/归堆）, from, to, material, quantity, priority, planAt。当前仿真都在两处同料料堆间转运，外部入出库使用库存指令。生产调度员可用。
- `editTask` id 加上述同一组字段，仅排队中。另有 `reorderTask` id, direction（up/down）。生产调度员可用。
- `dispatch` id, craneId。生产调度员可用。
- `accept`、`start`、`pause`、`resume`、`cancel`、`abort`、`complete` 均传任务 id。complete 另传 actual（确认吨数）。abort 传 reason，其余可传 reason。生产调度员和远程操作员可用，取消仅调度员。已派发 → 接收 → 开始 → 暂停/恢复或完成。进度随仿真时间增长，最高 99%，允许提前人工计量完成。
- `control` id 为天车 id，command 为 接管/交回/切换模式/急停/复位/模拟故障/排除故障/模拟超时/检修/结束检修。切换模式另传 mode。模拟故障可传 fault 为 通信中断/限位触发/称重异常/视频中断/定位异常/驱动故障/设备互锁。前五项和模拟超时限远程操作员，模拟故障、排除故障、复位和检修类另允许维护人员。现场模式先接管，再切换其他模式。交回后模式为现场。故障或急停恢复后任务仍需手动恢复。
- `stock` type（入库/出库/转堆/盘点/调整）, pileId, quantity, note。转堆另传 to。盘点为实盘总量，调整为带符号差量，其余为正数。生产调度员可用。
- `savePile` id, name, material, capacity, min, max, enabled。仅管理员，编辑现有料堆。
- `saveMaterial` id, name, spec, enabled。仅管理员，编码不存在即新增，引用中不可改名。
- `alarm` id, op（确认/转派/备注/复归/关闭），转派另传 assignee，备注另传 note，其他可传 note。生产调度员、维护人员、远程操作员可用。待确认 → 确认 → 处理中 → 复归 → 已复归 → 关闭，故障未消除拦截复归，转派/备注限未关闭。

## 一次完整的调用

下面的例子假设服务刚初始化，调度员准备将石灰石从 A3 调至 B3。先读取快照并找到排队任务，再从 recommendations 中选择第一个 ok 为 true 的设备。示例使用演示会话的管理员角色走完流程。在浏览器同源页面中执行以下逻辑，每一步按上一次响应的 revision 提交。操作员确认、现场信号和设备反馈在此均为仿真。

```js
let state = await (await fetch('/api/state')).json()
const current = state.tasks.find(t => t.status === '排队中' && t.from === 'A3')
const device = current?.recommendations.find(r => r.ok)
if (!device) throw Error('当前没有可调度设备')
async function submit(action, fields = {}) {
  const response = await fetch('/api/action', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({action, id: current.id, revision: state.revision, confirm: true, ...fields})
  })
  const result = await response.json()
  if (!response.ok) throw Error(result.error)
  state = result
}
await submit('dispatch', {craneId: device.craneId})
await submit('accept')
await submit('start')
await submit('complete', {actual: 155.5})
console.table(state.ledger.filter(item => item.taskId === current.id))
```

示例完成后应能查到同一任务号下的两条转堆流水，A3 为 −155.5 t，B3 为 +155.5 t。再次提交该任务的完工请求会返回 409。一次人工转堆的两条流水按 groupId 关联。若网络断开而无法判断请求是否已执行，请先重新读取状态并核对任务和日志，避免重复提交手工调整。

## 验证、状态与运行边界

- 角色由本机演示会话决定。作用域为浏览器 Cookie，客户端传入 role 字段不能覆盖本次操作身份。切换身份的专用指令对全部演示用户开放，服务重启后重新建立管理员演示会话。上线须另接真实身份认证与授权策略。
- 数量以吨为单位，接口允许最多三位小数。仅盘点可输入 0，仅调整可输入负数。料堆必须满足 0 ≤ 下限 < 上限 ≤ 容量，库存不小于 0 且不超过容量。处于已派发、已接收、执行中或已暂停的任务占用来源和目标料堆，禁止手工记账。
- 新建和编辑任务时按高、中、低优先级及计划时间插入队列，保留其他任务的人工顺序。匹配先排除占用或不可用设备、禁用料堆、同轨越位、库存不足和容量不足等情况，再按预计斗数与到取料点的仿真距离排序。计划时间用于排序和显示，不触发无人派发。
- 切换模式、接管、交回、急停和模拟超时允许远程操作员执行。模拟故障、排除故障、检修和结束检修允许维护人员执行。复位对两者开放。所有操作限本机仿真。任何画面中的急停均无法停止现场机械。
- 服务保留最近 120 份已保存的场景快照，每 30 秒及业务变更后采样，轮询响应另附本次实时画面。时间点的间隔可能不等。设备运行时间按状态区间统计，任务进度按仿真走时估算，实际吨位须人工确认。SQLite 日志与业务记录在本机持久化。
- HTTP 400 表示参数或前置条件不满足，403 表示角色或同源校验失败，404 表示对象不存在，409 表示状态冲突或版本过期。413 表示请求超过 32 KiB，415 表示缺少 JSON 媒体类型。409 后重新读取最新状态并由操作员核对，不自动重试。
