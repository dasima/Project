# 界首复合肥发货系统 Go 实现

Go 提供岗位工作台和 JSON API，PostgreSQL 保存订单、运单、凭证和操作日志，Kubernetes 部署应用和数据库。业务范围从 ERP 订单接入到司机签收，参考《界首复合肥发货数字化-项目介绍》。

```mermaid
flowchart LR
    U[岗位工作台和 ERP 接口] --> K[Kubernetes Service]
    K --> A[Go 副本 1]
    K --> B[Go 副本 2]
    K --> C[Go 副本 3]
    A & B & C --> R[PostgreSQL 读写 Service]
    R --> P[主库]
    P --> S[副本 1]
    P --> T[副本 2]
```

## 业务实现

- 订单按来源版本导入并去重，调度也可录入订单。配载按余量占用，撤销释放占用，出厂核销。配载锁定品项和配方版本，ERP 更新后原运单仍引用原快照。
- 岗位工作台覆盖司机车辆审核、配载、司机接单、入园、过皮、叫号及电子装车票、配方异常与复核、四联单、装货、发货确认、重车过磅、复核、出厂和签收。复磅按有效重量重新计算净重，同时重置复核确认。所有成功流转写入操作日志，例外入园记录原因。
- 实现按单厂区部署、一张运单对应一条订单明细、整公斤、出厂按计划量核销、两名不同人员确认。称重净重独立保留，跨订单合单、实发量核销和公差按确认后的业务规则扩展。
- 界面采用响应式浏览器工作台，支持键盘式扫码枪输入运单号，浏览器打印四联单并由值班员确认出纸。ERP 提供规范化接入接口，真实 ERP 拉取、跨厂区司机同步及历史数据迁移需要现有系统接口和数据结构。原生 PDA、微信小程序、针式打印机版式和现场设备联测需用对应设备和平台配置完成。

## 本地运行

本机 kind 测试集群的工作台入口为 [127.0.0.1:8093](http://127.0.0.1:8093/)，通过下方的 Kubernetes 端口转发访问。以下命令用于直接运行 Go 服务，入口为 `127.0.0.1:8080`。

以下 PowerShell 命令使用本地测试口令。工作台访问令牌通过 CLI 发给对应岗位，业务服务保存令牌哈希。

```powershell
docker run -d --name jieshou-dev-db -p 127.0.0.1:15432:5432 -e POSTGRES_USER=logistics -e POSTGRES_PASSWORD=local-dev -e POSTGRES_DB=logistics postgres:17
$env:DATABASE_URL = 'postgres://logistics:local-dev@127.0.0.1:15432/logistics?sslmode=disable'
go run . migrate
go run . issue-token dispatch-01 dispatch
go run . issue-token registry-01 registry
go run . issue-token driver-01 driver
$env:HTTP_ADDR = '127.0.0.1:8080'
go run .
```

打开 [本地工作台](http://127.0.0.1:8080/)。其余岗位可用相同命令签发令牌，岗位标识为 `gate`、`yard`、`scale`、`print`、`shipper`、`checker` 和 `erp`。先创建司机账号，再由登记岗位审核司机和车牌，然后创建订单和配载。可以用 `issue-token` 为同岗位账号轮换令牌。

## Kubernetes 部署

集群提供 CloudNativePG 控制器、至少三个可调度节点和动态供应的持久卷。部署前将 `deploy/k8s/kustomization.yaml` 的应用镜像替换为可从集群拉取的仓库镜像，生产部署固定镜像摘要和存储类。对外入口接入集群现有的 HTTPS Ingress 或网关，令牌仅通过 HTTPS 使用。数据库连接验证 PostgreSQL 服务名和集群 CA。

```bash
docker build -t jieshou-logistics:v0.1.0 .
kubectl apply --server-side -f https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/v1.27.1/releases/cnpg-1.27.1.yaml
kubectl -n cnpg-system rollout status deploy/cnpg-controller-manager
kubectl apply -k deploy/k8s
kubectl -n jieshou-logistics wait --for=condition=Complete job/jieshou-migrate-v1 --timeout=25m
kubectl -n jieshou-logistics rollout status deploy/jieshou-logistics
kubectl -n jieshou-logistics exec deploy/jieshou-logistics -- /logistics issue-token dispatch-01 dispatch
```

应用固定 3 副本，使用节点分布约束、滚动更新、优雅退出和预算为 2 的 PodDisruptionBudget。就绪探针只在能访问已迁移的读写数据库时就绪，存活探针单独检查进程。CloudNativePG 部署 1 主 2 从，实例分布在不同节点，写入需至少 1 个同步备库确认。同步备库不足时，数据库等待恢复再确认写入。故障切换期间，客户端使用原 `Idempotency-Key` 和相同请求体重试。

生产验收使用目标集群的控制平面、故障域、存储和网络，测量入口、应用和数据库的恢复时间。备份需要接入生产对象存储，配置基础备份和 WAL 归档并进行恢复演练。业务 RPO、RTO 和实测值由上线验收记录确认。

## 接口与验证

业务接口使用 `Authorization: Bearer <token>`。POST 还需要 `Idempotency-Key`，相同账号重放相同请求会返回已有成功结果。多个副本通过同一数据库事务共享重试记录。运单动作附带当前 `version`，工序或版本改变时返回 `409`。

| 路径 | 用途 |
| --- | --- |
| `GET /api/me` | 当前账号与岗位 |
| `GET /api/orders`、`POST /api/orders` | 订单查询、规范化订单接入或人工录入 |
| `GET /api/drivers`、`POST /api/drivers` | 司机车辆查询和审核、设置黑名单 |
| `GET /api/waybills`、`POST /api/waybills` | 查询运单和配载 |
| `POST /api/waybills/{id}/actions` | 按角色推进工序 |
| `GET /api/waybills/{id}/events`、`GET /api/tickets` | 操作日志和计件数据来源 |

订单请求字段为 `id`、`revision`、`product`、`formula_version`、`formula`、`total_kg`。一个外部订单明细使用同一个 `id`，更新时递增 `revision`。字段样例和运单动作见 `integration_test.go`。

在独立测试数据库配置 `TEST_DATABASE_URL` 后执行 `go test -count=1 -v ./...`。测试覆盖两个 Go 实例并发配载、重放、撤销回冲、配方快照、黑名单例外入园、复磅清理复核凭证及订单核销和签收。用 Docker 和 kind 可部署本机高可用测试环境，`deploy/kind-test.yaml` 用于建立名为 `jieshou-ha` 的集群。测试需要取消本地控制平面节点的默认调度污点，让三个实例都能分布到三个节点。加载镜像后执行上面的 Kubernetes 部署命令，并运行以下命令。

```powershell
$testConfig = Join-Path $env:TEMP 'jieshou-kind-test.kubeconfig'
kubectl --kubeconfig $testConfig -n jieshou-logistics port-forward svc/jieshou-logistics 8093:80
# 在另一终端运行
$testConfig = Join-Path $env:TEMP 'jieshou-kind-test.kubeconfig'
./deploy/failover-test.ps1 -Kubeconfig $testConfig
```

故障演练会在专用 kind 集群删除当前主库 Pod，检查替代实例晋升、已确认请求重放、新写入和旧版本拦截。kind 的各节点共用一台主机，生产故障域需要独立验证。

### 本地验证记录

| 场景 | 结果 |
| --- | --- |
| 两个 Go 实例连接真实 PostgreSQL 跑完整流程 | 通过。覆盖并发配载、请求重放、撤销回冲、岗位校验、复磅、出厂及签收。 |
| 三节点 kind 部署 | 应用 3/3 可用，PostgreSQL 3/3 就绪，数据库迁移 Job 完成。 |
| 删除一个应用 Pod | 恢复到三个应用副本，演练期间通过 Service 请求工作台 12/12 次成功。 |
| 删除 PostgreSQL 主库 Pod | 观察到短暂就绪中断。调整关停等待配置后，22.4 秒内验证替代实例晋升、已确认请求重放、新写入及旧版本拦截。这是单次本地演练耗时。 |
