# chy 容灾、扩容与回滚手册

适用于 [部署手册](deployment.md) 中的四个常驻进程、两个 Job 及外部 PostgreSQL 和 Redis。值班操作使用同一份已核验的 `CHY_KUBE_CONTEXT` 与 `chy_kubectl` 函数。先记录事故时间、命名空间、发布提交、镜像摘要和配置版本。工单不得包含密钥、客户消息或支付凭证原文。

## 1. 目标与边界

| 故障域 | 建议恢复目标 | 必要前提 |
|---|---|---|
| 单 Pod 或单节点异常 | 5 分钟内可用容量回到目标值 | 两个以上节点、足够空余容量、镜像可拉取 |
| 应用版本异常 | 15 分钟内完成回退或切走流量 | 保留上个健康版本、审核过兼容性、部署身份可用 |
| 数据库或可用区故障 | 多可用区自动切换后 15 分钟内恢复服务 | 托管高可用 PostgreSQL 与 Redis、稳定写端点、健康节点可调度 |
| 区域故障或误操作 | 目标 RPO ≤ 5 分钟，RTO ≤ 60 分钟 | 异地 WAL、备份与备用集群、合规的数据存放区域、可用的密钥与证书副本 |

以上是待演练的目标。实际 RPO 取决于 WAL 可恢复点，实际 RTO 需要包含检测、决策、恢复、核账与流量切换。区域备份可能缺失最近数分钟的交易，应以财务凭证、供应商用量和平台流水三方核对为恢复条件。Kubernetes 清单本身无法提供数据库复制或异地备份。

## 2. 首次定位

```bash
chy_kubectl get deployments,pods,hpa,pdb,services,jobs
chy_kubectl get endpointslices
chy_kubectl top pods
chy_kubectl get events --sort-by=.lastTimestamp
chy_kubectl rollout history deployment/chy-api
chy_kubectl logs -l app.kubernetes.io/name=chy-api --since=10m --prefix --tail=100
```

先看上游调用错误、HTTP 5xx、响应耗时、在途请求、可用副本、数据库连接池及工作队列，再决定处置。SSE 返回 200 后也可能中断，需同时核对结束标记和供应商调用结果。下列 PromQL 按路由保留聚合维度。多集群采集时应另外加上集群与命名空间过滤。

```promql
sum by (route, status) (rate(chy_http_requests_total[5m]))

histogram_quantile(0.95,
  sum by (route, le) (rate(chy_http_duration_seconds_bucket[5m])))

sum by (provider, model, result) (rate(chy_provider_calls_total[5m]))
```

| 现象 | 先采取的措施 | 恢复判据 |
|---|---|---|
| 大量 Pod Pending 或 OOM | 检查配额、节点资源、镜像仓库、单 Pod 内存及并发。先增加节点容量或降低入口流量 | EndpointSlice 已有足够就绪端点，重启计数稳定 |
| API 429 与长连接增加 | 按[供应商、模型组和拒绝原因](monitoring.md)定位项目或全组限额。饱和时降低受影响组的入口并发。切换组名或回退时按[分组限流手册](rate-limiting.md)排空并恢复匹配的镜像和配置 | 健康组仍可调用，受影响组的在途请求及延迟回到基线 |
| 单一上游超时、认证或授权失败 | 暂停受影响渠道，检查密钥版本、有效期、合同及供应商可用性。保留原请求记录 | 受控测试成功，客户授权与模型映射一致 |
| OIDC 发现或 JWKS 失败 | 检查签发方 DNS、证书、时钟、出口和签名密钥轮换 | 合法身份恢复，其他租户依旧不可访问 |
| 财务证书过期 | 暂停入账入口，先更新信任链再轮换服务与客户端证书，保留原业务凭证 | mTLS、客户端 URI 和令牌校验通过，同一凭证只入账一次 |
| Redis 不可用 | 暂停新推理，修复主端点、TLS 或网络。恢复时按低并发逐步放量，注意周期限额可能已重置 | 限流及并发控制可用，项目之间互不影响 |
| PostgreSQL 不可写 | 暂停推理和财务写入，切换至唯一可写主库，保留事件与审计证据 | 数据库只存在一个写入源，账务核对通过 |
| worker 积压或死信 | 先查看数据库锁等待、连接数和重试原因。仅在数据库有余量时扩容 | 未决任务年龄下降，死信逐笔登记、核对和处理 |

严禁把结果未知的上游请求当作未调用，也不要通过更换幂等键重新发送推理。超时后优先查询 `GET /v1/requests/{request_id}`，依据供应商用量和已入账记录处理。

## 3. 扩缩容与容量预算

[HPA 配置](../deploy/k8s/scaling.yaml) 中 API 为 2–12 个副本，worker 为 2–6 个。CPU 目标是 requests 的 65%，内存为 requests 的 80%，HPA 采用两项指标建议副本数的较大者。扩容按 60 秒最多增加 100%，稳定窗口 15 秒，缩容稳定窗口 300 秒，每 120 秒最多减少 1 个副本。管理和财务服务各固定 2 个副本。

- 排期活动先检查数据库连接余量、节点容量、负载均衡器连接上限、供应商并发和账户预算。长连接以等待上游为主，CPU 低时也可能耗尽连接。按实测每 Pod 稳定并发估算 `所需副本 = 向上取整(峰值每秒请求数 × 平均请求秒数 / 每 Pod 可承载并发)`，另加故障冗余。
- 连接预算按所有组件分别计算 `(最大副本 + 发布额外副本 + 尚未排空的旧副本) × 单 Pod pool_max_conns`，再计入 Job、运维、备份和连接代理。仅按每组 1 个发布额外副本及每 Pod 5 个连接估算，四组为 `(13 + 7 + 3 + 3) × 5 = 130`，实际还需为终止中的 Pod 留余量。若超预算，先降低每 Pod 连接上限或扩容数据库。
- 现有 HPA 使用资源指标。需要按在途请求或任务最老等待时间扩容时，先部署自定义指标适配器并压测阈值。外部 429 升高时盲目增加副本会增大上游压力。

以下为临时预扩容示例。先记录当前值，实际数值需符合容量评审。HPA 管理的副本通过调整最小值变更，直接修改 Deployment 副本数会被覆盖。

```bash
chy_kubectl get hpa chy-api chy-worker
chy_kubectl patch hpa chy-api --type=merge -p '{"spec":{"minReplicas":6}}'
chy_kubectl patch hpa chy-worker --type=merge -p '{"spec":{"minReplicas":4}}'
chy_kubectl rollout status deployment/chy-api --timeout=12m
chy_kubectl get pods -o wide
```

流量回落且无积压后将 minReplicas 恢复到变更前的值。长期变更同步提交到 Kustomize 配置，避免下次发布恢复默认值。管理或财务容量不足可调整其 Deployment 的 replicas 并保留修改记录。

## 4. 发布、回退与灰度

### 发布前

1. 确认推荐版本已在预发布环境完成验收。记录四个 Deployment 的当前 revision、镜像摘要、ConfigMap 版本、Secret 版本和数据库迁移版本。确认当前无其他发布或手工更新正在进行。
2. 数据库迁移先增加字段或新表，先兼容新旧应用并完成数据回填，再在独立窗口移除旧结构。对涉及价格和渠道的变更保留旧版本。无法向后兼容的变更需要专门停机方案。
3. 部署采用 `maxUnavailable=0`、`maxSurge=1`、就绪后等待 10 秒、终止宽限 230 秒，上游最长 180 秒。实际排空还受入口、客户端和云负载均衡超时影响。PDB 的 `minAvailable=1` 仅限制自愿驱逐，不能防止节点突然失效或容量不足。

### 更新失败

[发布脚本](../deploy/release.sh) 先保存已健康的 Deployment 修订号。迁移或同步 Job 失败会在更新工作负载之前停止。应用资源写入或滚动检查失败时，脚本尝试对已变更的 Deployment 执行 `rollout undo --to-revision` 并重新检查。脚本最后仍返回失败，必须先核实恢复状态。首发没有旧修订可恢复，保持入口关闭。

脚本只回退 Pod 模板，数据库、Secret、ConfigMap、HPA、网络策略及 Service 必须分别复核。控制面断连、流水线被取消、Deployment 修订号尚未刷新等情况可能令自动回退不完整。滚动完成后出现的业务错误也需要值班人员判断。

### 人工回退

先冻结其他发布并确认旧版本能读取当前数据库、目录和密钥。若仅 API 模板有误，查看历史并明确选择已验收的版本。

```bash
chy_kubectl rollout history deployment/chy-api
: "${GOOD_REVISION:?请指定已验证的历史修订号}"
chy_kubectl rollout undo deployment/chy-api --to-revision="$GOOD_REVISION"
chy_kubectl rollout status deployment/chy-api --timeout=12m
```

若四个服务要恢复到同一历史镜像，使用完整仓库名和摘要。该命令只更新镜像并等待滚动，不修改网络、不运行 Job。若中途失败，需检查四项 Deployment 的实际镜像后逐项恢复。

```bash
: "${PREVIOUS_IMAGE:?需要上个健康版本的完整镜像摘要}"
IMAGE="$PREVIOUS_IMAGE" bash deploy/release.sh restore-image
chy_kubectl get deployments -o 'custom-columns=NAME:.metadata.name,IMAGE:.spec.template.spec.containers[0].image,READY:.status.readyReplicas'
```

如配置有误，先冻结受影响模型或服务，再从受控配置库恢复批准版本。按部署手册重新同步、重启对应进程。单价恢复应追加新的生效版本，已产生的历史请求仍按原价格核算。禁止为了应用回退直接将生产库回退到旧快照。

### 灰度选择

默认发布执行滚动更新。若业务要求按比例灰度，先在独立 Deployment 和独立 Service 安装候选 API，使用互斥 selector，复用同一受控地区识别、授权和幂等存储。由支持权重的入口控制器在测试租户验证后按 1%、10%、50%、100% 逐步切换，每档覆盖至少一个代表性观察窗口。已开始的 SSE 保持原连接。出现异常时将候选权重置零，排空后撤下。此项需要现场网关配置，默认清单没有启用加权分流。

## 5. PostgreSQL 与区域级恢复

1. 每日做加密基线备份，持续归档 WAL 到独立故障域。监控最近一次可恢复时间和备份失败，建议保留至少 14 天，按实际监管和数据保留要求调整。密钥、身份信任、配置及镜像摘要应另行备份。
2. 宣告事故时暂停可信入口、管理写操作和财务入账，停止旧区域 worker 对存储的写入。通过数据库或网络层隔离旧主，确认旧区域和定时任务无法继续提交。仅切换 DNS 不能避免双写。
3. 对普通故障优先通过数据库平台提升健康副本。若发生误删或逻辑损坏，从事故前已核实的时间点恢复到隔离的新实例，保留原库用于比对。检查 schema 版本、角色权限、索引、业务数据及恢复时间。
4. 使用只读核账账号执行下方检查。逐笔对齐恢复点之后的支付确认凭证、上游账单和历史请求。已成功却缺失的入账只能由财务系统依据原始唯一凭证补录。已扣款或状态未知的推理不得自动重放。账务差异按复核流程处理，保留原始流水。
5. 更新数据库与 Redis 端点，再按部署手册启动备用环境。限制新流量，先确认旧事件能够安全续处理，复核未决金额、单据重复入账保护、地区限制及证书链。恢复内网和小比例外部流量，待错误率与队列稳定后再扩大。
6. 记录最晚已确认交易时间、实际恢复点、服务恢复时刻和仍在复核的请求数。回切时重新同步数据并再次隔离非活动写入端，严禁两个独立账本同时接收流量。

```bash
PGSERVICE=chy-audit psql -X -v ON_ERROR_STOP=1 -f monitoring/checks.sql
```

[核查 SQL](../monitoring/checks.sql) 中 A、B 两组差异预期均为 0 行。C 至 F 分别检查超时预留、未完成任务、待核成本和渠道到期。worker 通过数据库租约领取任务，单次租约 30 秒，重试达到上限后进入死信或复核状态。仅在确认原有租约、请求状态和流水后才允许按审批流程修复。不得直接清空 outbox、手工覆盖钱包余额或删除历史流水。

## 6. 演练验收

本地可以使用 [故障演练脚本](../ops/drill.py)。它会停止并重启当前测试环境的 worker 和 Redis，重启时 Compose 也可能再次执行幂等初始化任务。仅在没有其他使用者的独立模拟项目中执行。命令在模块根目录运行，先确保没有其他服务占用[本地手册](local.md)列出的端口。

```bash
docker compose -p chy-drill up --build -d
python -B ops/smoke.py
python -B ops/drill.py --project chy-drill
docker compose -p chy-drill down
```

第一项演练要求 worker 停止后生成请求保留预留、重复请求返回原编号，恢复后仅扣一次。第二项要求 Redis 中断期间新推理返回 503，存活探针保持成功，就绪探针失败，服务恢复后钱包没有变动。两项均不访问外部供应商。

| 频次建议 | 预发布演练 | 记录与通过条件 |
|---|---|---|
| 每次版本变更 | 执行 `bash deploy/test-release.sh`，再在预发布环境模拟错误镜像和配置同步失败 | 保留上一版本，未运行不应执行的 Job，回滚后可正常调用 |
| 每月 | 排空一个测试节点、制造长 SSE、模拟 worker 退出和 Redis 主从切换 | 新请求可受控恢复，旧请求有明确状态，原幂等键无二次扣费 |
| 每季度 | 从异地备份恢复到独立数据库并切换测试入口 | 记录实测 RPO/RTO，核对财务与供应商数据，账务差异归零后方可验收 |

每次演练保留时间线、受影响请求数量、恢复动作、复核结果、遗留风险和责任人。不得为验证故障处理而中断现网服务。
