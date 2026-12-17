# 第五阶段实战 · 接入监控、模型与持久化知识库

**先用一次 504 回答三个问题。** 哪个请求真的超时了？时间花在哪个跨度？如果上次复盘指向数据库，本次报告为什么仍应优先检查下游首字节？

本阶段沿用第二阶段的任务、步骤、租约与恢复机制。把 [Engine](phase5/model/engine.go) 当成 Worker 的执行策略，跟踪一条日志从数据源返回，怎样变成下一轮允许查询的请求号，最后变成报告里的证据。第三阶段的检索和排序也在这里接入 PostgreSQL。

## 1. 从最小实验开始

下文命令均在发版包根目录的 PowerShell 中使用。**只读源码和离线验证时，无需启动任何服务。** 有 Go 1.24+、依赖与 Git 的环境可运行以下测试。测试用进程内 HTTP 替身、临时 Git 仓库和虚构的故障，未设置 `TRACEPILOT_TEST_MONITOR` 时跳过真实监控集成测试。

```powershell
go test -p 1 -count=1 -v -run 'TestFixedQueries|TestDenyOutsideScope|TestSimulateAndRead' ./phase5/connectors ./phase5/simulator
```

先看 [TestSimulateAndRead](phase5/simulator/simulator_test.go) 中的 `timeout`，再看 [TestFixedQueries](phase5/connectors/connectors_test.go) 对跨服务记录、窗口右端点和额外日志字段的处理。能解释这两段测试，再开始跟踪完整的 Agent。

### 三个相互独立的开关

| 任务字段 | 可选值 | 影响 |
| --- | --- | --- |
| `source` | `snapshot`、`monitor` | 从固定 Go 样本取数，或通过只读连接器查询监控和 Git。默认 `snapshot`。 |
| `mode` | `off`、`direct`、`mcp` | 关闭手册工具、进程内检索、经本机 MCP 子进程交付检索结果。默认 `direct`。 |
| `live` | `false`、`true` | 使用预设决策脚本，或实际调用支持原生工具调用的模型。默认 `false`。 |

建议每次只改一项。先跑 `snapshot + off + false`，然后用同一题开启 `direct`。下一次换成 `mcp`，检查引用的来源、版本和章节能否对上。最后再接监控。`monitor + false` 也能读真实监控接口，模型选择仍由脚本决定。

## 2. 让一条请求走完四轮

以下是**准备好启动环境后**的手动操作。发版包提供 Windows 入口。默认 `.\start-team.ps1` 启动本机演示模式与练习数据库，工作台地址为 [127.0.0.1:8936](http://127.0.0.1:8936/)。已有演示进程时直接使用。快捷登录只支持离线模型。团队练习库和第二阶段练习库相互独立。

在另一个 PowerShell 终端运行以下示例。它只向本机演示接口提交一条快照任务，不调用外部模型。

```powershell
$base = 'http://127.0.0.1:8936'
Invoke-RestMethod -Method Post -Uri "$base/v1/demo" -ContentType 'application/json' -Body '{"name":"developer"}' -SessionVariable tpSession
Invoke-RestMethod -Uri "$base/v1/me" -WebSession $tpSession

$key = [guid]::NewGuid().ToString('N')
$payload = '{"case":"timeout","source":"snapshot","mode":"direct","live":false}'
$job = Invoke-RestMethod -Method Post -Uri "$base/v1/runs?service=gateway" -WebSession $tpSession -Headers @{'Idempotency-Key'=$key} -ContentType 'application/json' -Body $payload
$until = (Get-Date).AddSeconds(75)
do {
    Start-Sleep -Milliseconds 500
    $run = Invoke-RestMethod -Uri "$base/v1/runs/$($job.run_id)?service=gateway" -WebSession $tpSession
} while ($run.status -in @('queued','running') -and (Get-Date) -lt $until)
$run.status
$run.steps | Format-Table step_no,kind,name,status,call_id
$run.report | ConvertTo-Json -Depth 6
```

`POST /v1/runs` 第一次返回 202。网络重试时复用原来的 `$key` 和请求体，正常重放返回 200 与同一任务号。换案例、数据源或知识模式时使用新键。若状态是 `waiting_review`，先核对已发送的调用，避免再次计费。`failed` 表示执行未成功，`succeeded` 也可能交付一份诚实的 `insufficient` 报告。

**用这张表核对默认手册已发布时的离线脚本。** 一次模型回复可以提出两次工具调用。Worker 将每次实际执行单独记录为步骤。

| 模型轮次 | 脚本提出的动作 | 要观察的输入和结果 |
| --- | --- | --- |
| 1 | `search_logs` 与 `query_metrics` | 日志 L1 带回 `gw81`，指标 M1 描述服务层的首字节 P99。两者粒度不同。 |
| 2 | `get_trace` 与 `list_changes` | `gw81` 已进入授权集合。T1 路由 3 ms 成功，T2 下游 8001 ms 超时。当前场景可以没有变更记录。 |
| 3 | `search_knowledge` | 查询文本由用户问题和已观察到的结构化信号组成。K1 指向手册的具体来源、版本与分块。 |
| 4 | 生成结构化报告 | `verify` 逐项检查引用。L1 与 T2 共同支持下游等待超时。尚需比较通道延迟和调用前剩余预算。 |

这条脚本路径包含 4 次模型决策和 5 次工具执行，共 9 步。切换 `off` 后少一次检索和一次模型决策。真实模型可选择其他合法路径。任务上限为 5 次模型请求、6 次工具调用，同轮最多 2 项。`InputLimit=16384` 按序列化后的字节数控制输入，不能直接拿来计算 Token 费用。

## 3. 按执行顺序设置断点

建议以函数名定位，代码更新后行号可能变化。若使用预编译包阅读输出，切回源码用 IDE 调试时，请选择与当前任务同一版本的 API 和 Worker。

| 顺序 | 源码与函数 | 暂停时要看什么 |
| --- | --- | --- |
| 1 | [submit.go](phase6/team/submit.go) 的 `App.submit` | 比较 `x.Source`、`i.Start`、`i.End` 与已存在的任务。判断什么情况下会调用模拟器。 |
| 2 | [engine.go](phase5/model/engine.go) 的 `Profile`、`Policy` | 检查模型、数据源和版本摘要。关闭检索后，工具声明里应移除 `search_knowledge`。 |
| 3 | [replay.go](phase5/model/replay.go) 的 `Replay.Complete` | 观察 `seen` 和 `items`。第二轮从 `items["L1"].TraceID` 得到请求号。 |
| 4 | [plan.go 的 NextWith](phase2/plan.go) 与 [engine.go 的 Engine.Execute](phase5/model/engine.go) | 追踪 `a.Kind`、`a.Allowed`、`a.Observed`。找出同一批次内阻止提前授权的代码。 |
| 5 | [connectors.go](phase5/connectors/connectors.go) 的 `Config.Execute` | 比较 `Scope` 和 `call.Function.Arguments`。成员、服务、时间窗不能从模型工具参数中取得。 |
| 6 | [search.go](phase5/vectorstore/search.go) 的 `Search`、`CheckHits` | 观察授权过滤、向量模型版本、候选片段、排序结果，确认交付前核验了哪一版原文。 |
| 7 | [replay.go](phase5/model/replay.go) 的 `pair`、`verify` | 分别试着删除 T2、把 T2 换成 T1、把 K1 当作唯一依据，找出拒绝 `hypothesis` 的条件。 |

## 4. 切换到监控连接器

需要模拟监控环境时，手动执行 `.\start-team.ps1 -Mode monitor`，由 [Compose 配置](deployments/monitor/compose.yml) 启动监控组件。发版包中的 `runtime/monitor-bin/simulator` 供 Linux amd64 容器挂载，`tracepilot-simulator.exe` 供 Windows 原生运行。二者共用 18935 端口，选择其中一种。Windows 独立运行方式和采集目标配置见 [监控指南](deployments/monitor/README.md)。

团队 API 就绪后，把上一节的 `$payload` 改成下面的内容，生成新 `$key` 再提交。也可以在工作台选同样的组合。

```json
{"case":"timeout","source":"monitor","mode":"direct","live":false}
```

首次提交且未给出时间窗时，API 调用 `POST /simulate` 生成一组虚构数据。若显式传入 `window_start` 和 `window_end`，系统直接读取该窗口，避免重复注入。窗口按左闭右开处理，最长 30 分钟。本机模拟器按请求开始时刻归入一秒窗口，跨度可在窗口结束后完成。

| 证据 | 真实接口与约束 | 适合验证的问题 |
| --- | --- | --- |
| L 日志 | [Loki](phase5/connectors/telemetry.go) 按服务、固定信号和可选请求号过滤，最多 20 条 | `upstream_timeout` 与 `pool_wait_timeout` 能否区分？ |
| T 链路 | [Jaeger](phase5/connectors/telemetry.go) 要求已授权的 32 位小写十六进制请求号，复核跨度所属服务与开始时间 | 单条失败跨度和完整链路给出的耗时是否一致？ |
| M 指标 | [Prometheus](phase5/connectors/telemetry.go) 用原始样本时间过滤，按 15、60 或 300 秒分桶取组内最大值 | 组内最大 P99 与全局 P99 为什么不能混用？ |
| C 变更 | [Git](phase5/connectors/git.go) 只读最近 1000 条提交，匹配受约束的标题、服务、类型和时间窗，最多返回 10 条 | 当前版本出错与发布时间接近，尚缺哪些因果证据？ |
| K 手册 | [PostgreSQL](phase5/vectorstore/search.go) 筛选当前授权、已发布、未过期的片段，每次取 1 至 5 条 | 手册能建议下一步，能否替代当前请求的日志与链路？ |

**再做四次反例。** `pool` 应先查连接池等待，`rate` 应核查上游 429 和配额，`release` 要保留发布与错误之间的因果不确定性，`empty` 即使命中手册也应给出 `insufficient`。固定快照和模拟监控的部分数值不同，核对同一请求的证据关系即可。

如果没有指标，先区分三种状态。工具返回 `SOURCE_UNAVAILABLE` 表示访问失败。返回 `ok=true` 且 `items=[]` 表示指定窗口内没有匹配记录。Prometheus 的 `up=0` 表示抓取失败。三者都不能作为服务正常的依据。连接器地址可由可信部署者通过 `TP_PROMETHEUS`、`TP_LOKI`、`TP_JAEGER`、`TP_GIT_DIR` 和 `TP_SIMULATOR` 指定。

## 5. 持久化手册，再比较两种调用方式

团队版初始化后，默认本机库为 `127.0.0.1:55484/tracepilot_team`。以下是可信维护人员使用的练习命令，操作的是网关知识库。源码方式可以把 `.\tracepilot-knowledge.exe` 替换为 `go run ./cmd/knowledge`。

```powershell
.\tracepilot-knowledge.exe -mode list
.\tracepilot-knowledge.exe -mode search -q '网关 504 首字节超时 upstream_timeout' -k 2
.\tracepilot-knowledge.exe -mode mcp-search -q '网关 504 首字节超时 upstream_timeout' -k 2
```

在默认手册中查找 `gw-first-byte@v2#0`。比较两次返回的 `source`、`version`、`ordinal` 和 `text`。`keyword_rank` 与 `vector_rank` 分别来自 BM25 和余弦相似度排序。[融合排序器](phase3/knowledge/search.go) 对每路正分命中累加 `1 / (60 + rank)`，名次从 1 开始。两路都排第一时得分约 0.0328，不能解释成故障概率。

- **看存储。** [迁移脚本](phase5/vectorstore/005_vectors.sql) 保存 1024 维 `real[]`。`backend=pgvector` 时由数据库执行余弦计算，`backend=postgres-array` 时把授权向量读回 Go 做精确计算。实际后端以命令返回为准。
- **看进程边界。** [SearchMCP](phase5/vectorstore/mcp.go) 在父进程先完成授权检索，创建一次性回环票据，子进程通过标准输入输出完成 MCP 调用并领取绑定参数的结果。父进程再核对回填和版本。子进程无需数据库密码。此路径会短暂启动子进程并监听一个随机回环端口。
- **看换版。** 按 [知识库操作指南](phase5/vectorstore/README.md) 给独立来源导入 v1、v2，再执行 `expire`。在 [Import 与 Rebuild](phase5/vectorstore/store.go) 观察向量生成与数据库事务的边界。已失效来源不会因为再次运行 `seed` 自动复活。导入前须由人完成审核和脱敏。

## 6. 可选的真实模型实验

正式登录模式使用 `.\start-team.ps1 -Mode all`，关闭演示快捷登录。只有准备好发送经批准的数据并承担可能的费用时，才配置外部服务。不要把密钥写入源码、命令历史或截图。

| 能力 | 运行前配置 | 如何触发 |
| --- | --- | --- |
| 对话与 Function Calling | `TP_ENABLE_LIVE=1`、`TRACEPILOT_ENDPOINT`、`TRACEPILOT_MODEL`，按需注入 `TRACEPILOT_KEY` | 地址为完整的 `/chat/completions` 接口。正常登录后确认 `GET /v1/me` 返回 `live=true`，提交时再显式设置 `live=true`。 |
| 外部向量模型 | `TP_ENABLE_EMBED=1`、`TRACEPILOT_EMBED_ENDPOINT`、`TRACEPILOT_EMBED_MODEL`，按需注入 `TRACEPILOT_EMBED_KEY` | 团队服务初始化或检索时可能发出请求。独立知识库命令另需 `-remote-embed`。模型必须支持批量输入与 1024 维输出。 |

切换向量模型时，用新模型配置完成 `-mode rebuild -remote-embed`，并让检索进程使用同一模型版本。重建会把当前作用域的有效手册发送到配置的服务。默认的离线特征哈希依赖词面重合，对同义改写能力有限。

## 7. 面试前做一次代码评审

| 面试官可能追问 | 建议现场演示 |
| --- | --- |
| 模型猜到另一个请求号，系统靠什么拦截？ | 在 `Config.Execute` 查看格式合法但不在 `Allowed` 内的 ID，解释 `FORBIDDEN` 与查询无结果的差异。 |
| 为什么还需要检索前后两次鉴权？ | 用旧版手册构造一次命中，再撤权或换版。沿 `CheckHits` 展示过期引用如何被拒绝。 |
| 有四种数据源同时异常，能不能直接判定发布导致事故？ | 演示 `release` 的日志、失败跨度与变更，提出按版本分组的错误率、对照组和回滚前后数据需求。 |
| 模型效果好不好，怎么证明？ | 保持同一题、同一窗口、同一预算，对比关闭检索与开启检索时的证据正确率、误判、延迟和用量。把失败与未知费用单列。 |

**交付边界。** 当前脚本根据案例名预设查询顺序，能够验证执行与校验代码。真实模型自主选工具的准确率需要另测。链路演示只按时间展示顺序跨度，复杂并行依赖还需关键路径算法。知识检索面向小型语料，采用精确扫描。现场验证已读回虚构的 Loki 日志、Jaeger 的 8001 ms 失败跨度和独立 Git 提交。Prometheus 查询接口正常，测试时模拟器未开放抓取端口，`up=0`，实际故障指标数值验证已跳过。详见 [实测记录](deployments/monitor/README.md)。
