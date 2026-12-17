# 第二阶段 · 让一次排障在进程重启后继续

第一阶段把所有消息放在 `Run()` 的局部变量里。现在试想，模型已经选了 `search_logs`，你查到了 L1，进程在发第二次模型请求之前退出。下一位 Worker 如何知道自己该做什么？

## 第一个实验，先看一次失败

打开 [本机排障实验室](http://127.0.0.1:8932/)，选 **回包丢失 → 不检索 → 开始排查**。之前提交过任务时，按钮会显示“在当前会话中排查”。

1. 看第一条记录。它处于 `unknown`，任务停在 `waiting_review`。刷新页面，任务应保持原状。
2. 点“确认重试”。新 Worker 领取任务，租约版本递增。第一条记录保留，后面增加新的模型请求。本演练不会产生费用。
3. 再选“慢调用”。第一步会等待约 8 秒。点“断开订阅”，再重新连接，观察事件序号继续增长。再跑一单并点“取消任务”，检查旧进程不能提交报告。

### 从零启动

在包含 `go.mod` 的目录打开 PowerShell。Windows x64 已提供程序。使用 Go 1.24+ 可以修改源码，压缩包内的 `vendor` 含固定版本依赖。完整工作台需要 Docker Desktop 支持 Linux 容器。首次启动若本机没有 `postgres:16-alpine` 镜像，Docker 会拉取镜像。

```powershell
.\start-lab.ps1
```

脚本使用 [compose.lab.yml](compose.lab.yml)，只绑定本机 55483。首次运行生成随机练习库密码，存放在当前项目 `runtime/phase23-password.txt`，请不要分享此文件。数据库使用专用卷 `tracepilot-lessons_labdata`。已有本机预览时直接打开浏览器即可。同一台电脑请从首次启动的项目目录管理该数据库，避免不同目录各自生成密码。

- `.\start-lab.ps1 -Source` 从源代码启动。默认使用随包二进制，修改代码后需要切到源码模式或重新编译。
- `.\start-lab.ps1 -Mode test` 在当前练习库旁创建随机命名的独立临时测试库，验证后清理临时库。测试需要 Go。
- 在前台按 Ctrl+C 停止本次应用。若本机预览在后台运行，可用 `Get-Process -Name tracepilot-lab | Select-Object Id,Path` 核对进程路径，再用 `Stop-Process -Id <核对后的进程号>` 停止对应实例。`.\start-lab.ps1 -Mode stop` 停止本项目数据库并保留数据。
- 没有 Docker 仍可执行 `.\tracepilot-lab.exe -mode compare -rag off` 或 `go run ./cmd/lab -mode compare -rag off`，观察内存里的单步循环。此方式不测试持久化。

## 第二个实验，逐步读源码

| 要回答的问题 | 推荐断点和变量 |
|---|---|
| 20 个相同提交为什么只入队一次？ | [store.go](phase2/store.go) 的 `Submit`。看数据库唯一约束、`ON CONFLICT`、规范化时间后的 `Digest`。同键换问题返回 409，重放沿用原任务已保存的配置。 |
| 为什么不能只存最后一条回答？ | [plan.go](phase2/plan.go) 的 `Next`。在已提交两步时检查 `history` 中的两条初始消息和 `assistant + tool`。按 ID 恢复配对，`observed` 中有 L1，`allowed` 中刚获得 gw81。 |
| 两个进程同时抢任务会怎样？ | [001_core.sql](design/sql/001_core.sql) 的 `claim_run` 使用 `FOR UPDATE SKIP LOCKED`，按数据库时间授予租约。读 [worker.go](phase2/worker.go) 的 `renew` 和 `fenced`，分别检查进程、版本和有效期。 |
| 什么时刻可以发外部请求？ | `Worker.execute` 中先提交 `begin` 和 `sent` 事件，再在事务外执行 `Action.Execute`，最后由 `complete` 原子写入步骤结果、证据和事件。 |
| 哪些故障可以重试？ | `recoverSent` 将未确认步骤标记为 `unknown`。只读查询可在预算内另起一步，模型请求先等人复核。新版本不能覆盖旧调用历史。 |
| 断线如何补发？ | [api.go](phase2/api.go) 的 `stream`。优先读 `Last-Event-ID`，手动重新连接时使用 `after`。从 `events.seq > 游标` 的位置继续，重新校验服务权限。 |
| 如果刚好在保存报告时取消？ | `finish` 把报告、引用、会话摘要、终态和事件放进同一事务。`Decide` 先锁任务行，已提交的终态保持不变。 |

`step_no` 统计物理调用，`seq` 统计已提交的任务事件，`lease_epoch` 表示谁拥有执行权。它们用途不同。接管后会增加一次领取事件，已经成功的工具调用不会增加。

## 第三个实验，真的让 Worker 退出

最省事的方式是运行 `.\start-lab.ps1 -Mode test`。若想手工演示，先确保本项目没有其他 Worker 在抢单，尤其注意默认 `all` 自带一个 Worker。打开两个终端，都进入当前项目目录。

**终端 A** 只开 API 和数据库。打开工作台后选择“网关 504”和“不检索”，提交一次，此时任务应在排队。

```powershell
.\start-lab.ps1 -Mode api
```

**终端 B** 先运行到日志已经提交的第 2 步，再启动接管者。程序自动读取当前目录的本机练习库配置。

```powershell
.\tracepilot-lab.exe -mode worker -ttl 3s -exit-after 2
.\tracepilot-lab.exe -mode worker -ttl 3s
```

工作台应显示 5 步。第 1、2 步属于第一次租约，第 3～5 步属于新租约。`search_logs` 只出现一次。这里用明确的退出点模拟崩溃，另有测试直接构造发送后未确认的状态。最后按 Ctrl+C 停止两个前台程序。

想看数据库里实际保存了什么，在第三个终端执行只读查询。以下命令用本机 Docker 容器内的练习角色，不用打印密码。

```powershell
docker exec tracepilot-lessons-db-1 psql -U tracepilot -d tracepilot_lab -c "SELECT r.status, s.step_no, s.kind, s.name, s.lease_epoch, s.status FROM tracepilot.steps s JOIN tracepilot.runs r ON (s.workspace_id,s.run_id)=(r.workspace_id,r.id) WHERE r.id=(SELECT id FROM tracepilot.runs ORDER BY created_at DESC LIMIT 1) ORDER BY s.step_no"
```

## 可重复验证

```powershell
go test -count=1 -v -run 'TestPlanReplayFromCommittedPrefix|TestPlanBatchAuthorizationAndLimits' ./phase2
.\start-lab.ps1 -Mode test
```

[单步重建测试](phase2/plan_test.go) 在每一个已提交前缀上丢掉内存再计算下一步。[数据库集成测试](phase2/store_integration_test.go) 覆盖 20 个同键并发提交、双 Worker、过期拒写、旧版本写入触发 TP001、取消、复核、授权撤销和会话隔离。[HTTP 测试](phase2/api_test.go) 在第一个事件到达时主动断开连接，复核完成后从事件 2 补发，检查过期复核返回 409。未配置 `TRACEPILOT_TEST_DB` 的普通 `go test` 会跳过数据库集成用例。

### 范围与下一步

本课直接使用设计中的 PostgreSQL 核心表。练习版固定一个本机账号、一个 gateway 服务和一组虚构快照，默认工作台运行脚本模型。执行预算为 5 次模型请求、6 次工具调用、每轮最多 2 个调用，执行超时按 60 秒控制。恢复时按已保存步骤的时长估算余量，未确认的物理调用也计入次数。这里不实现真实供应商核账或远端只计费一次的保证。

服务只监听回环地址。问题、复核原因、模拟证据、步骤和报告会写入专用数据库，缓存和数据卷没有自动清理任务。只输入虚构或已脱敏的练习内容。未接入公司身份系统、生产监控和多租户隔离，不要将此端口暴露给团队。更多目标与当前实现的区别见 [团队版设计](design/INTEGRATION.md)。

**面试自测**　如果模型请求已经发出，进程随后崩溃，为什么数据库的唯一键和租约都不能保证供应商只计费一次？能用实际步骤和复核记录回答这个问题后，进入 [第三阶段](PHASE3.md)。
