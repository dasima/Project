# 第五阶段 · 从固定快照切换到四种只读数据源

[模拟器](../../phase5/simulator/simulator.go) 负责生成演练数据。Agent 只使用 [connectors](../../phase5/connectors/connectors.go) 里的查询方法。数据源地址、服务、已授权的请求号和时间窗由宿主确定，模型只能提交 [协议](../../design/contracts/tools.json) 内的枚举和数字。

## 先离线运行测试

在含 `go.mod` 的目录运行以下命令。需要 Go 1.24+ 和 Git。测试使用内存 HTTP 传输、临时 Git 仓库和真实 Go 查询逻辑，不启动监听服务，不需要模型或数据库。

```powershell
go test -p 1 -count=1 -v ./phase5/connectors ./phase5/simulator
go vet ./phase5/connectors ./phase5/simulator ./cmd/simulator
```

先看 `TestSimulateAndRead`。它把合成的 OTLP 和 Loki 数据通过内存传输传给三个查询适配器，并实际读取临时 Git 仓库的提交。再看 `TestFixedQueries`，检查当前服务以外的记录、窗口右端点和日志中的额外字段如何被丢弃。测试替身不能代替容器接口兼容性验证。

## 已有服务上的可选集成测试

[TestExistingMonitor](../../phase5/simulator/monitor_integration_test.go) 只访问本机已运行的组件，不开启 HTTP 端口。显式启用后会写入两组虚构的 Loki 日志和 Jaeger 跨度，并在临时 Git 仓库里提交一次发布记录。需要已有的本机监控环境。

```powershell
$env:TRACEPILOT_TEST_MONITOR = 'local'
try {
    go test -count=1 -run '^TestExistingMonitor$' -v ./phase5/simulator
} finally {
    Remove-Item Env:TRACEPILOT_TEST_MONITOR -ErrorAction SilentlyContinue
}
```

2026 年 12 月 17 日本机实测结果如下。

| 数据源 | 观察结果 |
| --- | --- |
| Loki | 从已运行的服务查回 504 超时日志和版本 v2 的 500 日志，均与对应请求号相符。 |
| Jaeger | 超时场景的路由为 3 ms，失败跨度为 8001 ms、`DEADLINE_EXCEEDED`、`first_byte=false`。发布场景的 `handler.v2` 持续 8 ms，状态为 `ERROR`。 |
| Git | 临时库读回一条 `deployment v2`，超时场景的时间窗内没有发布记录。 |
| Prometheus | 查询接口返回成功，采集目标 `tracepilot-simulator` 的 `up=0`。测试在内存中运行模拟器，没有可抓取的 HTTP 端口，两条故障样本数值断言均跳过。实际故障指标采集仍需单独联调。 |

## 组件与端口

| 模块 | 本机端口 | 实际读写 |
| --- | --- | --- |
| 模拟器 | 18935 | `POST /simulate` 写入合成数据，`GET /metrics` 暴露指标，`GET /health` 只确认进程可用 |
| Prometheus | 18936 | 1 秒抓取一次，查询端用 `/api/v1/query` 获取时间窗内的原始样本 |
| Loki | 18937 | 模拟器向 `/loki/api/v1/push` 写入日志，查询端用 `/loki/api/v1/query_range` 读取 |
| Jaeger | 18938、18939 | 前者提供查询 API 和 UI，后者接收 `/v1/traces` 的 OTLP HTTP JSON |
| Git | 无 | 模拟器在 `runtime/monitor-git` 创建带标记的独立演示仓库，只有发布场景写空提交。连接器只读取最近 1000 条提交标题 |

Compose 项目名为 `tracepilot-monitor`，仅向本机回环地址映射端口。Prometheus 另有 `tracepilot-team` 任务抓取 `host.docker.internal:8936/metrics`，团队 API 未启动时该目标显示离线。Jaeger 使用内存，Loki 使用容器内临时目录，不能把它们当作持久的生产数据源。

## 可选的本机联调

下面的步骤会启动服务，仅在你准备好联调时手动使用。默认用 Linux amd64 容器，先编译静态二进制。脚本所在路径请以包含 `go.mod` 的项目目录为基准。

```powershell
New-Item -ItemType Directory -Force -Path runtime/monitor-bin,runtime/monitor-git | Out-Null
$oldOS, $oldArch, $oldCgo = $env:GOOS, $env:GOARCH, $env:CGO_ENABLED
try {
    $env:GOOS = 'linux'
    $env:GOARCH = 'amd64'
    $env:CGO_ENABLED = '0'
    go build -trimpath -o runtime/monitor-bin/simulator ./cmd/simulator
    if ($LASTEXITCODE -ne 0) { throw '模拟器编译失败' }
} finally {
    $env:GOOS, $env:GOARCH, $env:CGO_ENABLED = $oldOS, $oldArch, $oldCgo
}
docker compose -p tracepilot-monitor -f deployments/monitor/compose.yml up -d
```

若选择 Windows 原生模拟器，请在新终端中设置 `$env:TRACEPILOT_PROM_CONFIG = 'prometheus.windows.yml'`，只启动 `docker compose -p tracepilot-monitor -f deployments/monitor/compose.yml up -d prometheus loki jaeger`，随后在模块目录执行 `go run ./cmd/simulator`。两种模式共用端口，请只选一种。Windows 模式依赖 Docker Desktop 能从 `host.docker.internal` 访问本机回环端口。若抓取被防火墙阻止，使用容器内模拟器模式。

Loki 冷启动时需等待 `http://127.0.0.1:18937/ready` 返回 200。准备好后，手动调用一次模拟接口。

```powershell
$result = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:18935/simulate' -ContentType 'application/json' -Body '{"service":"gateway","case":"timeout"}'
$result | ConvertTo-Json
```

响应含 `service`、`case`、`window_start`、`window_end` 和 `trace_id`。演示记录按请求开始时间归入同一秒，返回的时间窗左闭右开。跨度的结束时间可以晚于选定窗口。任务提交时沿用返回时间窗。保留初始请求号为空，观察 Agent 从日志获得追踪权限。每次仅允许一个模拟请求，冲突返回 409。非空案例在模拟器确认三类监控数据可读后才返回成功。若等待超过 9 秒，接口会返回 503，此时部分数据可能已经写入。

| 案例 | 现场信号 | 不应下的结论 |
| --- | --- | --- |
| `timeout` | 504、首字节等待 8001 ms、失败下游跨度 | 单凭超时无法区分网络慢和下游预算过短 |
| `pool` | 503、连接池等待、获取连接失败 | 无法直接判定是哪条 SQL 引起 |
| `rate` | 上游 429、额度耗尽跨度 | 仍需区分突发流量与配额调整 |
| `release` | 500、v2 处理失败、同窗 Git 发布记录 | 发布时间相近不能证明因果 |
| `empty` | 无新增数据，返回空请求号 | 空结果不能证明系统正常 |

`service` 支持 `gateway` 和 `billing`。监控采样值为教学预设，指标分桶按组取最大值，不能还原多个实例合并后的真实 P99。演示链路由两个顺序跨度组成，`critical_path` 仅按时间展示授权跨度。实际复杂拓扑应按父子和并行依赖计算关键路径。

停止本项目的演示容器可用 `docker compose -p tracepilot-monitor -f deployments/monitor/compose.yml stop`。Windows 原生模式额外在对应终端按 Ctrl+C 退出。不要将演示端口映射到公网或接入生产凭据。
