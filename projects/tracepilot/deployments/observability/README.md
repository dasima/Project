# 第六阶段 · 从任务总览追到单次调用

这里提供 Grafana 11.6.3 的独立 Compose 配置、三个只读演示数据源和一份包含 10 个面板的仪表盘。配置依赖现有监控网络 `tracepilot-monitor_default`，不会自行创建或重启 Prometheus、Loki、Jaeger。Grafana 只映射到 `127.0.0.1:18940`，默认允许匿名查看。请仅在本机虚构数据环境使用。匿名查看者能通过数据源查询练习数据，团队正式部署前应配置身份认证、访问控制和数据源隔离。

## 不启动服务的代码检查

在含 `go.mod` 的目录执行下列命令。遥测测试使用 HTTP 请求记录器和内存传输模拟器，不发出真实请求。

```powershell
go test -count=1 -v ./phase6/telemetry
go vet ./phase6/telemetry
docker compose -f deployments/observability/compose.yml config --quiet
```

## 指标如何对应数据库

[metrics.go](../../phase6/telemetry/metrics.go) 每次抓取设置 650 毫秒截止时间。Prometheus 按 [抓取配置](../monitor/prometheus.yml) 中的 `tracepilot-team` 作业访问 `host.docker.internal:8936/metrics`。工作台运行在宿主机时，Docker Desktop 需要能从该地址访问应用的回环映射。抓取失败时先查 Prometheus 的 Targets 和主机防火墙。不要为调试把工作台开放到公网。

| 查询 | 含义 |
|---|---|
| `up{job="tracepilot-team"}` 和 `tracepilot_db_up` | 第一项表示应用抓取成功，第二项表示数据库聚合成功。读取失败时不回填其他业务统计。 |
| `tracepilot_runs{status="waiting_review"}` | 需要人工核实的任务数。六种状态都有固定序列。 |
| `tracepilot_steps{kind="model",status="unknown"}` | 已发出、结果未确认的模型调用。 |
| `tracepilot_model_tokens{direction="input"}` | 已记录的输入 Token。输出使用 `output`。 |
| `tracepilot_unknown_usage` | 结束时输入或输出用量不完整的模型步骤。缺失记录不等于免费。 |
| `tracepilot_run_p95_seconds` | 所有留存成功任务从创建到完成的 P95 秒数，含排队。没有成功样本时不提供数值。 |
| `tracepilot_span_exports_total` | 当前进程向 OTLP 导出成功、失败或因并发限制丢弃的累计次数。 |

任务、步骤、Token 与延迟均是**数据库留存记录的即时统计**，数据清理后会减少。Grafana 时间范围控制图中展示哪些抓取时刻。它不会把统计口径改成该时段内创建的任务。面板不使用用户名、服务密钥、任务 ID 或原始报错做指标标签。

## 单次排障链路

[span.go](../../phase6/telemetry/span.go) 读取 `TP_OTLP_ENDPOINT`。留空时关闭导出。已启用本机 Jaeger 的演示环境可在应用启动前配置 `http://127.0.0.1:18939/v1/traces`，也支持只写回环地址和端口。导出采用 OTLP/HTTP JSON，限制同进程最多 16 个在途请求，每个请求另设 1.5 秒超时。退出时不会等待未完成的导出，短命进程可能丢失末尾跨度。

在已部署的环境中打开 [Grafana 团队总览](http://127.0.0.1:18940/d/tracepilot-team/tracepilot-team)，从待复核或失败任务定位到工作台历史记录，复制任务 UUID，去掉连字符后在 [Jaeger](http://127.0.0.1:18938/) 中按 Trace ID 查看。服务名为 `tracepilot-team`。同一任务的步骤共享 Trace ID，各有独立的 Span ID。只传固定步骤名、任务标识和成功或失败状态，避免把模型上下文、证据原文或鉴权头写入链路。

本包包含静态配置和本机离线测试。Grafana 数据源查询、实时抓取和 Jaeger 接收需要部署后联调。
