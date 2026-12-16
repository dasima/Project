# chy 监控与性能分析

四个进程各自监听 `9090/metrics`，Prometheus 每 15 秒拉取一次。业务端口 8080 不暴露指标。指标采集和健康探针不计入业务接口的请求量。使用 [Grafana 看板](../monitoring/grafana-dashboard.json) 可以分别查看接口、模型和结算任务。

## 接入

**Docker Compose** 使用 [prometheus.yml](../monitoring/prometheus.yml)。它按服务名访问 `api:9090`、`admin:9090`、`finance:9090` 和 `worker:9090`，并读取同目录的 [rules.yml](../monitoring/rules.yml)。Prometheus 容器应与这些服务位于同一内部网络，配置目录以只读方式挂载在 `/etc/prometheus`。默认只在 Prometheus 中显示告警，发送通知需要另行配置 Alertmanager 接收端。

**Kubernetes** 使用 [ServiceMonitor](../deploy/optional/servicemonitor.yaml)。在 Prometheus Operator 的选择器允许发现 `chy` 命名空间和相应标签后，按下方方式生成 PrometheusRule 并核对。命令以项目目录和已核验的 `CHY_KUBE_CONTEXT` 为前提。需要受控部署身份有管理这两种自定义资源的权限。

```bash
bash monitoring/render-operator.sh > /tmp/chy-prometheus-rule.yaml
kubectl --context "${CHY_KUBE_CONTEXT:?}" --namespace chy apply -f deploy/optional/servicemonitor.yaml
kubectl --context "${CHY_KUBE_CONTEXT:?}" --namespace chy apply -f /tmp/chy-prometheus-rule.yaml
```

- 集群若要求 Helm release 标签，先向两个资源增加实际部署的标签。Prometheus 需要访问 `chy` 命名空间的服务和端点，网络策略默认只允许 `monitoring` 命名空间访问 9090。
- 若使用普通 Prometheus，可通过 Pod 注解采集 9090，使用 relabel 将 Pod 的 `app.kubernetes.io/name` 复制为 `chy_service`，再将规则文件加入 `rule_files`。不要同时通过多条发现规则拉取同一个 Pod。
- 在 Prometheus Targets 中确认每个 Pod 对应一个 UP 目标，`sum by (chy_service) (up{chy_service=~"chy-.+"})` 应与实际健康副本数一致。访问日志可按响应头 `X-Request-Id` 关联，不将该值作为时间序列标签。
- Grafana 中先配置 Prometheus 数据源，再通过 Dashboards → Import 上传 [grafana-dashboard.json](../monitoring/grafana-dashboard.json)。顶部可切换数据源、接口与模型。看板有 12 个面板，默认显示最近三小时，30 秒刷新一次。抓取频率设置为 15 秒，便于 Grafana 选择合适的速率窗口。
- 默认规则和查询针对一套独立部署。共用 Prometheus 时先给所有指标加入集群或环境标签，在向量选择与聚合中保留相同的集群和命名空间，避免不同环境互相掩盖。

## 指标口径

| 名称 | 类型及标签 | 解释 |
|---|---|---|
| `chy_http_requests_total` | Counter · route、method、status | 处理结束时计数，状态码取首个最终响应头 |
| `chy_http_duration_seconds` | Histogram · route、method | 从进入业务中间件至处理结束，包含整段 SSE |
| `chy_inflight_requests` | Gauge · route、method | 当前仍在处理的请求与连接 |
| `chy_quota_admissions_total` | Counter · provider、model_group、kind、result | 每次 Redis 准入判定，区分项目与共享上限、RPM 与并发。放行后仍可能发生幂等冲突或余额不足 |
| `chy_quota_release_errors_total` | Counter · provider、model_group、kind | 处理结束时无法主动清理配额记录的次数，检查 Redis 可用性和租约过期回收 |
| `chy_provider_calls_total` | Counter · provider、model、result | 每次上游尝试计一次，结果为 success、rejected、unknown、cancelled、error |
| `chy_provider_duration_seconds` | Histogram · provider、model | 完整的上游调用时间 |
| `chy_provider_first_output_seconds` | Histogram · provider、model | 观察到首次输出的耗时，未收到输出的调用不计入。普通 JSON 通常要到响应组装后才有首次输出 |
| `chy_provider_tokens_total` | Counter · provider、model、direction | 上游已报告的输入 input、输出 output 数量，未知用量不填零 |
| `chy_outbox_events` | Gauge · status | 共享数据库内 ready、dead 两类结算事件数 |
| `chy_requests_in_review` | Gauge | 请求处于人工复核状态的数量 |
| `chy_outbox_oldest_seconds` | Gauge | 最老 ready 或 leased 结算事件自创建起的时间，无积压时为零 |
| `chy_queue_last_success_timestamp_seconds` | Gauge | 最近一次队列查询成功的 Unix 秒数 |
| `chy_queue_refresh_errors_total` | Counter | 队列查询失败次数，失败后保留上次成功值 |
| `go_*`、`process_*` | Go 客户端默认指标 | goroutine、GC、CPU 和进程常驻内存等运行时数据，具体字段随运行系统变化 |

`route` 采用 Go ServeMux 路由模板，404、405 和自动补斜杠跳转归入 `unmatched`。未知方法归入 `OTHER`。上游模型标签只应来自已批准的模型目录。请求正文、原始路径、客户参数、API Key、项目编号和具体的错误文本均不作为标签。

worker 启动时立即查询一次，之后每 15 秒更新共享数据库快照，单次超时 3 秒。每个 worker 读取同一批数据，使用 `max` 按状态去重。查询失败的副本会暂时保留旧值，应先检查快照新鲜度。HTTP 和上游计数器按实例分别计算 rate 后求和，避免重启时产生虚假尖峰。Prometheus 适合观察趋势，扣款与财务核对使用 [账务检查 SQL](../monitoring/checks.sql)。

## 常用查询

按供应商和模型组查看最近五分钟的限流次数。`project_*` 表示该项目达到上限，`group_*` 表示全组的共享上限已满。`kind` 为生成 `gen`、计数 `count` 或查询 `read`，查询使用固定标签 `local/queries`。放行标记为 `allowed`。若出现 `redis_error`，应排查 Redis 连接与脚本执行。

```promql
sum by (provider, model_group, kind, result) (
  increase(chy_quota_admissions_total{result=~"(project|group)_(rpm|concurrent)"}[5m])
)

sum by (provider, model_group) (
  increase(chy_quota_admissions_total{result="redis_error"}[5m])
)

sum by (provider, model_group) (increase(chy_quota_release_errors_total[5m]))
```

网关拒绝准入会返回 429，不产生上游调用。上游在实际调用后拒绝的请求通过 `chy_provider_calls_total{result="rejected"}` 分析，可能包含供应商的 400、429 等多种响应。

按路由、请求方法和状态码分组的每秒响应量。

```promql
sum by (route, method, status) (rate(chy_http_requests_total[5m]))
```

接口 P95 耗时和上游 P95 首次输出耗时，单位均为秒。两组分位数不能直接相减得出平台自身耗时。

```promql
histogram_quantile(0.95,
  sum by (route, method, le) (rate(chy_http_duration_seconds_bucket[5m])))

histogram_quantile(0.95,
  sum by (provider, model, le) (rate(chy_provider_first_output_seconds_bucket[5m])))
```

流式连接与模型异常趋势。SSE 已发送 200 后的断流可能只体现在 result 或业务请求状态中。

```promql
sum by (route) (chy_inflight_requests)

sum by (provider, model, result) (rate(chy_provider_calls_total{result!="success"}[5m]))

sum by (provider, model, direction) (increase(chy_provider_tokens_total[1h]))
```

共享队列当前情况及最近一次可用快照的年龄。

```promql
max by (status) (chy_outbox_events)

max(chy_requests_in_review)

time() - max(chy_queue_last_success_timestamp_seconds)
```

## 告警与验收

| 告警 | 默认条件 | 优先处理 |
|---|---|---|
| ChyServiceUnavailable | 某服务所有目标不可抓取或消失持续 2 分钟 | 查 Pod 和采集链路，区分服务故障与网络策略变化 |
| ChyHTTPErrorRatio | 五分钟内至少 50 次请求，5xx 超过 5% 持续 5 分钟 | 查接口、发布版本和数据库 |
| ChyUpstreamFailures | 五分钟内至少 20 次调用，上游拒绝、错误或结果未知超过 10% 持续 5 分钟 | 查上游授权、配额和可用性 |
| ChySlowFirstOutput | 五分钟内至少 20 个样本，P95 超过 10 秒持续 5 分钟 | 对比模型分组和流式调用占比 |
| ChyQueueSnapshotStale | 所有 worker 的最近成功快照超过 60 秒或缺失持续 2 分钟 | 查数据库、SELECT 权限和 worker |
| ChySettlementBacklog | 最老任务超过 120 秒持续 3 分钟 | 查锁竞争、worker 副本和任务重试 |
| ChySettlementDead | 存在死信持续 1 分钟 | 逐笔查原始记录及交易流水 |
| ChyManualReview | 存在需复核请求持续 5 分钟 | 分派财务复核，避免重复发起推理 |

阈值用于首次上线，需按模型、流式比例、正常负载及 SLA 调整。先执行两条规则测试，然后对受控测试项目做少量成功和失败请求，验证看板和告警恢复。工作流已通过隔离的 promtool 容器运行同一组检查。

```bash
cd monitoring
promtool check config prometheus.yml
promtool test rules rules-test.yml
```

如发生异常，按 [容灾与回滚手册](disaster-recovery.md) 处理。告警应携带接口或模型维度、开始时间及处置文档链接，禁止在通知中附上客户正文或密钥。
