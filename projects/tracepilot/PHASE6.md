# 第六阶段 · 从一个排障请求读懂团队版 Agent

网关报警后，开发者提交了一个 504 问题，客户端在收到响应前断线。他重试了 20 次。与此同时，管理员收回了他的服务权限。**会产生几条任务？谁能读报告？模型刚刚发出的请求还会收费吗？**

用这三个问题串起本课。先跑一次本机快照，记下任务号。再从登录、授权、提交、执行到复核逐步看代码，最后用独立测试库重现并发与撤权。

## 1. 先完成一单排障

在包含 `go.mod` 和 `start-team.ps1` 的目录打开 PowerShell。默认启动本机演示模式，需要 Docker Desktop 提供 PostgreSQL。初次使用时由启动脚本准备专用团队库。若已有团队版在运行，直接打开 [团队工作台](http://127.0.0.1:8936/)。

```powershell
.\start-team.ps1
```

1. 选择「开发者」快捷登录。确认右上角的服务是 `gateway`。进入「排障中心」，保留「首字节超时」「示例快照」「直连检索」，点击「开始排障」。这一组练习使用内置脚本与虚构数据。
2. 在「执行轨迹」展开「查看参数与回填」。找到 `search_logs` 返回的 `gw81`，再找 `get_trace` 的 `trace_id`。首轮同时申请日志和指标，程序逐个执行并回填。只有本轮结果齐全，下一轮才可以查新发现的请求号。
3. 在「证据与引用」对照 L1 和 T2。路由选择成功，仅用 3 ms。`atlas.chat` 耗时 8001 ms，直到截止时间都没有收到首字节。可以提出下游等待超时的假设。要区分上游变慢和网关预算过短，还需比较延迟分布与当时剩余的超时预算。
4. 记下任务 UUID、事件序号、租约版本和证据引用。离开页面，再从「排障历史」检索 UUID。打开原任务不会发起新的排查。
5. 改选「证据不足」再提交。预期任务状态为 `succeeded`，报告为 `insufficient`。执行器完成了取证，材料不足以支持具体归因。即使命中手册，K 类引用也不能单独证明当前故障。

| 证据前缀 | 读取路径 | 最值得核对的字段 |
|---|---|---|
| L 日志、T 链路 | `search_logs`、`get_trace` | 同一请求、时间窗、异常信号、失败跨度 |
| M 指标 | `query_metrics` | 指标名、分组和数值。聚合值无法单独指认某个请求 |
| C 变更 | `list_changes` | 版本与发布时间。时间接近只能提示进一步调查 |
| K 知识 | `search_knowledge` | 来源、版本、分块位置。历史经验用于指导下一步 |

**切换启动方式。** 同一地址一次只运行一个 HTTP 入口。换模式前先停止自己刚启动的进程。`.\start-team.ps1 -Mode all` 使用账号密码，API 与两个 Worker 在同一进程。`-Mode db` 准备数据库。分进程调试时，在两个终端分别执行 `.\start-team.ps1 -Mode api -Source` 和 `.\start-team.ps1 -Mode worker -Source`。`-Source` 适合修改源码后验证，需要 Go 开发环境。

本机初始账号口令保存在 `runtime/team-accounts.json`，数据库口令保存在 `runtime/team-password.txt`。只在本机读取，避免复制进聊天、代码或报告。新用户的密码哈希在首次初始化时写入数据库。修改文件不会重置已有账号或恢复已撤销的授权。部署、备份和恢复参阅 [部署手册](deployments/README.md)。

## 2. 从三个账号理解权限

用普通浏览器窗口和独立的隐私窗口分别登录两个账号，避免共享同一个登录 Cookie。下面是首次初始化的权限，管理员可修改服务授权和配额。

| 账号 | 初始服务 | 可操作范围 |
|---|---|---|
| `admin` | gateway、billing | 发起任务、查看自己的任务、管理知识、成员权限与配额、审核服务内反馈 |
| `developer` | gateway | 提交、取消和复核自己的任务，评价报告，在评测中心运行回归并复核样本 |
| `reviewer` | gateway | 查看获授权服务的运行统计、知识库和已有评测结果。角色为只读，不能提交任务或写入复核意见 |

**练习一，验证身份与服务边界。** 用开发者提交一单，切回管理员的 `gateway` 排障历史，管理员不会看到开发者的个人任务。以评审员登录时没有新建排障入口。测试代码还会绕过页面直接发起写请求，预期返回 403。未登录时访问 `GET /v1/me` 返回 401。无权读取的具体任务可能返回 404，以免泄露任务是否存在。

**练习二，区分三种反馈。** 开发者在已完成的报告下选择「有帮助」并提交脱敏说明。管理员在「反馈审核」中找到同一任务，点击「采纳」或「驳回」。用户更新评价会清除原审核状态。采纳不会自动发布知识。另有两条独立流程，任务的 `waiting_review` 用于核对调用结果，评测中心的人工复核用于判定报告质量。评测操作请选 `gateway`，见 [第四阶段](PHASE4.md)。

**练习三，验证撤权。** 推荐运行下文的隔离测试。在共享环境手动撤权会取消目标成员在该服务的排队、执行中和待复核任务。重新授权不会恢复这些已取消任务。只有独立练习环境适合直接在「成员与权限」操作。

## 3. 建议按这条调用链打断点

从 [TestTeamEndToEnd](phase6/team/team_test.go) 进入调试器。它用内存 HTTP 请求和真实隔离数据库驱动同一套 Handler，既能单步执行，又能复现角色差异。表中列出稳定的函数名，直接在 IDE 中定位即可。

| 断点 | 观察变量或 SQL | 需要解释的行为 |
|---|---|---|
| [工作台 runPage / watchRun](web/team.html) | `lastBody`、`lastKey`、`last_seq` | 相同输入在请求失败后可复用幂等键。收到成功响应后清空旧键。页面用 SSE 通知刷新详情，同时定时补读。 |
| [auth.Login / Current](phase6/auth/auth.go) | `accounts.hash`、`logins.digest`、`expires_at` | 密码采用 bcrypt。浏览器持有随机会话值，库里只存其 SHA-256 摘要。Cookie 设置 HttpOnly、SameSite=Strict，TLS 下增加 Secure，默认 8 小时过期。 |
| [App.Handler / route](phase6/team/http.go) → [access.Check](phase6/access/access.go) | `user.ID`、`user.Workspace`、`svc.ID` | 服务名来自请求，成员与工作区从登录记录恢复。通过服务授权后再检查角色，任务查询还绑定所有者。 |
| [App.submit](phase6/team/submit.go) | `Idempotency-Key`、`previous`、`i.SessionID`、`s.Profile` | 同键重试沿用首次选定的时间窗和会话。新任务返回 202，幂等重放返回 200，异参冲突返回 409。 |
| [Store.Submit](phase2/store.go) → [governance.Admit](phase6/governance/limits.go) | `created`、`active`、`daily`、`FOR UPDATE` | 在新插入任务的同一事务检查配额，超限整笔回滚并返回 429。重复请求直接复用原任务。 |
| [Worker.Process / execute](phase2/worker.go) → [NextWith](phase2/plan.go) | `lease_epoch`、`pending`、`allowed`、`observed` | 接管时从已确认步骤恢复调用配对，重建已授权请求号和证据。过期执行者无法提交迟到结果。 |
| [Engine.Policy / Execute](phase5/model/engine.go) | `r.Profile`、`a.Kind`、`sc`、`checkHistory` | 复核配置指纹、当前服务授权与知识命中有效性，区分模型、只读工具和检索。模型拿不到数据库连接信息。 |
| [pair / verify](phase5/model/replay.go) → [Store.finish](phase2/worker.go) | `TraceID`、`report.Refs`、`close_run` | 先按故障类型校验同请求的信号组合，再在短事务里提交报告、引用、会话摘要和终态事件。 |

### 一次提交里有三层并发控制

- **HTTP 重试。** 连接级 advisory lock 以成员和请求键为范围，串行处理同键的首次准备工作。每进程最多 6 个提交占用该入口，数据库连接池上限为 16，给事务、查询和执行器留出连接。这个数量用于本机练习，线上需结合实例数和数据库容量测算。
- **任务去重与配额。** 唯一键为工作区、所有者、幂等键。争用不同键的同一成员由账号行锁串行检查额度。新任务已经在当前事务内可见，因此比较条件是 `active > capActive`。默认最多 3 个排队或运行中的任务，每日 200 个。按上海自然日统计，跨服务合计，已取消的任务仍计入当日数量。
- **执行权。** Worker 通过 `SKIP LOCKED` 领取任务。团队版租约为 15 秒，续租间隔采用 `min(TTL/3, 1 秒)`。写入同时核对持有者、版本、运行状态、数据库时钟和授权。先提交 `sent` 再发请求，避免持有事务等待网络。模型调用结果不明时先复核，不能承诺外部只计费一次。

[核心表与租约函数](design/sql/001_core.sql) 负责 `runs → steps → evidence → reports / report_refs` 和 `events`。[团队增量迁移](migrations/006_team.sql) 加入 `accounts`、`logins`、`audit_log` 和反馈审核字段。授权、撤权和配额变更会写入审计表，现有审计范围不包含每一次读取。

## 4. 跑一次可复现的并发验证

完整回归可以直接执行 `.\start-team.ps1 -Mode test`。只想调试本课时，使用下面的命令选中两个团队测试。

先确认本机练习库已经就绪。团队集成测试严格检查地址、角色和库名，另外创建随机命名的临时库。结束时比对库名与 OID 后清理该临时库。测试会关闭外部模型、向量接口和链路导出。未设置测试连接时，相关用例会显示 `SKIP`。

```powershell
go test -count=1 -v ./phase6/telemetry
$previousTestDB = $env:TRACEPILOT_TEAM_TEST_DB
$env:TRACEPILOT_TEAM_TEST_DB = 'postgres://tracepilot:' +
    (Get-Content -Raw -LiteralPath .\runtime\team-password.txt).Trim() +
    '@127.0.0.1:55484/tracepilot_team?sslmode=disable'
try {
    go test -count=1 -v -run '^TestTeam(EndToEnd|ConcurrentIdempotency)$' ./phase6/team
} finally {
    $env:TRACEPILOT_TEAM_TEST_DB = $previousTestDB
}
```

| 测试 | 预期 |
|---|---|
| `TestTeamConcurrentIdempotency` | 同一用户 20 个并发请求，1 次 202、19 次 200，任务号一致，库里只有一条任务与一条排队事件 |
| `TestTeamEndToEnd` | 五类虚构快照交付报告。测试覆盖越权、配额、反馈审核、撤权取消、重授权、退出登录和指标脱敏 |
| `TestMetricsBoundedLabels` | 仅固定标签集合可出现在指标中。数据库不可用时报告 `tracepilot_db_up 0`，不伪造业务零值 |
| `TestSpanPayload / TestLocalOnly` | 校验本机 OTLP 目标、任务与跨度标识、重复结束保护，错误详情不随跨度发出 |

## 5. 运行监控里最容易混淆的两个数字

**P95。** 「运行监控」从 `/v1/stats` 获取当前服务有完成时间的任务耗时，使用离散分位数，单位为毫秒。[Prometheus 指标](phase6/telemetry/metrics.go) 的 `tracepilot_run_p95_seconds` 统计整个团队库留存的成功任务，用连续分位数，单位为秒。两者都包含排队时间。排查差异时先对齐服务、终态、单位与分位数算法。

**Token 用量。** `tracepilot_model_tokens` 只累计已知输入与输出。`tracepilot_unknown_usage` 单独统计已结束且用量不完整的模型步骤。脚本模式没有供应商账单。监控指标按数据库留存快照聚合，清理历史后值可能下降。

想追踪单次请求，可在已部署 Jaeger 的本机环境设置 `TP_OTLP_ENDPOINT`，再启动执行器。任务 UUID 去掉连字符即可按 Trace ID 搜索。各步骤使用独立 Span ID。导出并发上限为 16，超时 1.5 秒，拥塞会丢弃并计数。导出计数属于当前进程，API 与 Worker 分进程时不能仅看 API 指标判断 Worker 导出是否成功。详见 [可观测性说明](deployments/observability/README.md)。

## 6. 面试时用失败路径解释设计

**为什么模型已收到响应，任务仍可能进入人工复核？** 进程可能在收到响应后、提交数据库前退出。接管者只能看到 `sent`，无法确定供应商是否已经计费。管理员撤权也无法撤回已经发出的请求。需要保留调用记录，核对外部账单后明确决定是否继续。

**为什么有了服务授权还要检查任务所有者？** 同一服务的开发者可能共享手册和汇总指标，问题正文和取证结果仍属于提交人。测试里另一位开发者拿到任务 UUID 也无法读取详情。撤权时终止未完成任务，继续写入会被租约条件挡住。

**一条发布记录为什么不能证明回归？** 变更时间提供调查方向。应先核对同请求日志和失败跨度，再比较新旧版本的错误率、请求量与流量分配。现有 `verify` 只覆盖教材中的信号配对，无法自动证明自然语言中的全部因果判断。

**试用边界。** 默认快捷登录只适合本机。团队版已有本地账号、角色和服务授权，正式共享仍需完善身份接入、登录限流、密钥轮换、受保护的监控出口和数据保留策略。`/metrics` 默认不要求用户登录。正则脱敏只能覆盖部分常见模式。快照、监控演练和协议测试都不能替代真实模型验证、独立故障样本和同事试用数据。
