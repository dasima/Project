# chy 的 Kubernetes 部署与 CI/CD

本手册在 Linux 或 Git Bash 下使用，起始目录为 `projects/chy-gateway/`。所有生产命令都面向独立命名空间 `chy`。脚本默认只渲染 YAML。运行发布命令前由值班人员核对目标上下文、镜像摘要、数据库与配置版本。

## 1. 决定部署边界

**升级分组限流时**，先核算多组累计的 RPM、并发和可选共享上限。旧版与新版使用不同 Redis 键，混合接流会使限额暂时放大。切换及回滚步骤见[分组限流手册](rate-limiting.md)。鉴权、请求解析和模型路由先于模型限流，可信入口应限制连接速率、请求体和超时。

| 组件 | 启动参数 | Service 入口 | 配置与依赖 |
|---|---|---|---|
| chy-api | api | HTTP 8080，仅开放 `/v1` | PostgreSQL、Redis、平台 HMAC、上游账号及授权文件 |
| chy-admin | admin | HTTP 8080，仅内网管理入口 | PostgreSQL、OIDC 发现及 JWKS、平台 HMAC |
| chy-finance | finance | HTTPS 8080，仅财务服务 | PostgreSQL、双向 TLS、客户端 URI、财务令牌 |
| chy-worker | worker | 无业务端口 | PostgreSQL，处理异步任务 |
| chy-migrate / chy-sync | migrate / sync | 一次性 Job | 分别使用 DDL 角色与目录同步角色，sync 另挂载账号配置 |

四个常驻进程均通过独立的 `9090` 提供 `/livez`、`/readyz` 和 `/metrics`。Service 均为 ClusterIP。应用清单不创建公网负载均衡器、身份提供方、存储服务、DNS、云防火墙、真实供应商账号或证书。

- 准备仍在维护的 Kubernetes 版本、兼容的 kubectl、启用 NetworkPolicy 的 CNI、Metrics Server 和至少两个调度节点。建议跨可用区部署，预留滚动更新所需的额外容量。清单用 Kubernetes 1.31 格式校验，生产版本应按组织支持周期选择。
- PostgreSQL 16 使用专用数据库、私网高可用写端点、TLS 主机名校验、时间点恢复和备份演练。Redis 7 使用私网高可用主端点、认证、TLS 与专用资源配额。副本的最终一致性不适合钱包和幂等写入。
- 生产只接入批准的供应商 API 合约，逐一核对转售权限、终端所在地、目标模型、数据处理范围及有效期。ChatGPT 订阅、Claude Code 登录会话均不能用作 API 账号。无法确认地区、使用权或数据传输依据时保持该渠道关闭。
- 检查 [网络策略](../deploy/network/policies.yaml)。默认使用 kube-system 下的 kube-dns、RFC1918 IPv4 私网 PostgreSQL 5432 和 Redis 6379/6380。按实际端点收窄 CIDR。NodeLocal DNS、IPv6、集群内数据库、其他端口以及不同的 CNI 转换顺序均需适配。策略只过滤端口和 IP，API 的公网 HTTPS 与 admin 的 OIDC HTTPS 还应由出口设备按批准的域名收窄。
- 由独立入口控制器接收外部 HTTPS。API 入口位于 `ingress-nginx`，管理入口位于 `chy-admin-ingress`，控制器标签为 `app.kubernetes.io/component=controller`。替换控制器时同步更改策略，限制能够创建这些标签或修改入口规则的主体。财务仅允许 `finance` 命名空间的 `app.kubernetes.io/name=credit-confirmation`。监控采集来自 `monitoring`。
- 在集群启用 Secret 静态加密、访问审计与准入限制。可创建 Job 或更新 Deployment 的主体有能力间接挂载命名空间内的 Secret，需要按高权限主体管理。运行容器不挂载 Kubernetes API 令牌。

**公网开放前必须完成地区校验。** 受信边缘服务先删除客户端提交的所有 `X-Chy-Region`，根据已核验的终端位置重新写入唯一的地区代码，无法确认时直接拒绝。只允许该入口访问 API，禁用任何可跳过校验的直连路径。示例 Ingress 没有地理识别功能，不能单独用于公网。验收时从客户端传入与实际地点不同的地区值，确认入口已覆盖该值且未授权渠道不会收到调用。

## 2. 准备镜像与目标环境

先在无集群连接的开发机核对清单和发布逻辑。

```bash
bash deploy/release.sh check > /tmp/chy-preview.yaml
bash deploy/test-release.sh
docker build -t chy-gateway:local .
```

`check` 未设置 `IMAGE` 时会打印示例摘要，仅供检查。实际镜像应取自 CI 的步骤摘要或组织的镜像仓库。下列命令使用已经由运维环境设好的变量，缺失时停止。后续命令在同一受控终端运行。

```bash
set -euo pipefail
: "${CHY_KUBE_CONTEXT:?请选择经过核准的 Kubernetes 上下文}"
: "${IMAGE:?需要仓库全名及 sha256 镜像摘要}"
export IMAGE CHY_KUBE_CONTEXT
test "$(kubectl config current-context)" = "$CHY_KUBE_CONTEXT"
chy_kubectl() { kubectl --context "$CHY_KUBE_CONTEXT" --namespace chy "$@"; }
kubectl --context "$CHY_KUBE_CONTEXT" create namespace chy --dry-run=client -o yaml |
  kubectl --context "$CHY_KUBE_CONTEXT" apply -f -
bash deploy/release.sh check > /tmp/chy-release.yaml
```

命名空间由平台管理员初始化一次。私有仓库需要向节点提供只读的镜像拉取权限，或在专用命名空间的 default ServiceAccount 中追加已创建的 imagePullSecrets。Job 也使用该账号。CI 所发镜像默认是 Linux AMD64，在 ARM 节点上应先为目标架构构建并验证。

## 3. 初始化 PostgreSQL 与身份

1. 由 DBA 创建专用数据库及六个独立登录角色。迁移账号 `chy_migrate` 需要在该库建 schema 的权限，兼作 `chy` schema 的所有者。其余角色为 `chy_api`、`chy_admin`、`chy_finance`、`chy_worker`、`chy_sync`。禁止角色间的相互继承和业务角色的 DDL 权限。口令从密钥系统发放。
2. 在第 4 节准备好 Secret 后执行下方迁移。首次执行仅适用于空的应用 schema。迁移成功后由拥有对象的账号执行 [授权脚本](../ops/grants.sql)。`PGSERVICE` 指向本地受控 PostgreSQL 服务配置，口令通过系统凭据机制提供。
3. 身份系统向受信用户签发 OIDC ID Token，`aud` 匹配管理客户端，`tenant_id` 为 UUID，`iss` 和 `sub` 稳定。平台管理员需先建立租户、用户与成员关系，业务接口不会自动把首个注册人设为管理员。

```bash
bash deploy/release.sh migrate
PGSERVICE=chy-owner psql -X -v ON_ERROR_STOP=1 -f ops/grants.sql
```

下面是首次开通一个租户的 psql 模板。只在正确的数据库上按已核准的身份执行一次。通过 `psql -v tenant_id=... -v tenant_name=... -v issuer=... -v subject=...` 提供参数。`issuer` 必须与已验证令牌中的完整签发者字符串一致。

```sql
BEGIN;
INSERT INTO chy.tenants(tenant_id,name) VALUES (:'tenant_id'::uuid, :'tenant_name');
INSERT INTO chy.users(subject) VALUES (:'issuer' || '|' || :'subject')
ON CONFLICT (subject) DO NOTHING;
INSERT INTO chy.memberships(tenant_id,user_id,role)
SELECT :'tenant_id'::uuid,user_id,'owner' FROM chy.users
WHERE subject=:'issuer' || '|' || :'subject';
COMMIT;
```

## 4. 注入生产配置

正式迁移之前先注入数据库 Secret。其他 Secret 与配置必须在启动常驻服务之前就绪。表中对象均位于 `chy`，由外部密钥管理系统同步或在受控运维环境创建。仅让对应进程读取所需键。

| 类型及名称 | 需要的键 | 说明 |
|---|---|---|
| Secret `chy-db-api`、`chy-db-admin`、`chy-db-finance`、`chy-db-worker`、`chy-db-migrate`、`chy-db-sync` | `CHY_DATABASE_URL` | 每项使用对应数据库角色和同一写端点，设置 `sslmode=verify-full`，按连接预算配置 `pool_max_conns` |
| Secret `chy-redis` | `CHY_REDIS_URL` | TLS 地址使用 `rediss://` |
| Secret `chy-auth` | `CHY_HMAC_KEY` | API 与管理服务共用，至少 32 字节的高熵随机值，须安全备份 |
| Secret `chy-oidc` | `CHY_OIDC_ISSUER`、`CHY_OIDC_CLIENT_ID` | HTTPS 签发者及客户端标识 |
| Secret `chy-finance-token` | `CHY_FINANCE_TOKEN`、`CHY_FINANCE_CLIENT_URI` | 独立高熵令牌和客户端证书上已批准的 URI SAN |
| Secret `chy-finance-tls` | `tls.crt`、`tls.key`、`ca.crt` | 服务端证书链、私钥、财务客户端 CA，服务端证书应覆盖调用方使用的 Service DNS |
| Secret `chy-providers` | 配置中引用的 `CHY_PROVIDER_*` | 一个上游账号对应一个环境变量，仅 API 读取 |
| ConfigMap `chy-accounts` | `accounts.json` | 不含任何密钥明文，API 和 sync 挂载在 `/etc/chy/accounts.json` |
| Secret `chy-public-tls` | `tls.crt`、`tls.key` | 仅在使用示例公网入口时需要，由证书系统管理 |

将 [生产模板](../config/accounts.production.json) 复制到仓库外的受控配置目录。将模型名、采购价和销售价、账号引用、合同及授权地区改为实际审批值。保留未授权渠道的禁用状态。若 PostgreSQL 或 Redis 使用内部 CA，需将受信 CA 挂载到相应工作负载和 Job，并设置客户端的证书信任路径。镜像使用系统公共 CA。

```bash
: "${ACCOUNTS_JSON:?请指定审核通过的账号 JSON 文件绝对路径}"
chy_kubectl create configmap chy-accounts --from-file=accounts.json="$ACCOUNTS_JSON" \
  --dry-run=client -o yaml | chy_kubectl apply -f -
```

密钥明文禁止进入代码仓库、GitHub Actions 日志、构建参数和 ConfigMap。Secret 使用 `envFrom` 注入，挂载的账号文件也在进程启动时读取。单独更新 Secret 或文件不会使运行进程自动切换配置。已发布的配置版本和密钥版本需可追溯。

## 5. 发布并验收

完成首次授权后执行发布。后续每次发布使用同一流程。发布脚本先应用网络策略，读取各旧版本并确认当前状态，执行服务端 dry-run，依次运行迁移和目录同步 Job，再应用四个 Deployment 等资源并检查滚动结果。Job 超过 300 秒或失败时中断，完成后保留约 24 小时。首次发布请保持外部流量关闭，直到验收完成。

```bash
bash deploy/release.sh release
chy_kubectl get deployments,pods,services,jobs,hpa,pdb,networkpolicies
chy_kubectl get endpointslices
chy_kubectl get events --sort-by=.lastTimestamp
chy_kubectl port-forward service/chy-api 19090:9090
```

另开终端从本机检查内部监控端点。

```bash
curl --fail --silent --show-error http://127.0.0.1:19090/livez
curl --fail --silent --show-error http://127.0.0.1:19090/readyz
curl --fail --silent --show-error http://127.0.0.1:19090/metrics | grep '^chy_'
```

1. 确认所有 Deployment 已就绪，API/worker 的 HPA 可读到资源指标，两个 Job 成功。确认旧实例正在排空且没有循环重启。探针通过只说明进程和依赖已达到启动条件。
2. 在内网管理入口通过 `POST /admin/v1/projects` 建立测试项目并签发项目密钥。由平台管理员为批准的模型在 `chy.project_models` 中开通项目权限。财务系统使用独立 mTLS 客户端和令牌，按实际核准凭证完成测试项目入账。参见 [接口定义](../spec/openapi.json)。
3. 从可信业务入口验证 `GET /v1/models`、`GET /v1/balance`，再用低额度测试项目验证非流式与 SSE、按请求编号查询和重复幂等请求。真实供应商请求可能产生费用。检查请求与流水一一对应，未授权模型及无效身份均被拒绝。
4. 若使用 Prometheus Operator，确认 Prometheus 选取 `chy` 命名空间及 ServiceMonitor 的标签，然后执行 `chy_kubectl apply -f deploy/optional/servicemonitor.yaml`。普通 Prometheus 可按 Pod 的 `prometheus.io/*` 注解采集 9090。二选一，避免同一实例重复计数。确认每个 Pod 仅出现一次，端点为 UP。
5. 在出口和入口策略适配完成后，按现场的受维护入口控制器调整 [Ingress 示例](../deploy/optional/ingress.example.yaml)。替换域名、证书与 ingressClass，关闭 SSE 响应缓冲和自动重试。仅暴露 `/v1`，禁止公开 9090、`/admin`、`/internal`。样例使用 nginx 注解，未自动安装控制器或启用路由。
6. 开放小比例流量，观察 5xx、按模型错误、首包和完整请求耗时、预留积压与账务差异。异常时执行 [容灾与回滚手册](disaster-recovery.md)。

配置单独变更时，先保留上个版本和兼容账号，更新配置与 Secret，运行 `bash deploy/release.sh sync` 后执行 `chy_kubectl rollout restart deployment/chy-api` 和 `chy_kubectl rollout status deployment/chy-api --timeout=12m`。新旧实例并存期间应同时具备所需密钥。涉及不兼容的授权或价格修改应先暂停受影响模型并排空请求，再完成变更和验证。HMAC 换钥需单独规划项目密钥重发，直接替换会使已有摘要失效。

## 6. 启用 GitHub Actions

工作流位于仓库根目录的 [.github/workflows/chy-gateway.yml](../../../.github/workflows/chy-gateway.yml)。若将模块迁移为独立仓库，需要同步修改目录过滤、工作目录、Go 模块和 Docker 构建路径。

| 触发条件 | 实际行为 |
|---|---|
| 变更模块或工作流的 PR | 启动临时 PostgreSQL 16 和 Redis 7，校验 Go 模块、vet、竞态与集成测试、发布脚本、K8s 清单和告警。构建镜像后运行 Compose 冒烟测试及 worker、Redis 故障恢复演练 |
| 相关改动推送 main 或 master | 验证后将提交 SHA 对应的镜像推到 GHCR，输出完整摘要 |
| 在 main 或 master 手动触发，勾选 deploy | 验证及发包后进入 production 环境，按摘要发布，上一个发布执行结束后再执行下一次 |

- 由仓库维护者启用 Actions，允许发布任务写入对应 GHCR 包。对主分支和工作流文件设置受保护分支及评审。为 `production` 配置部署分支限制和必要审核人，工作流本身不能创建这些仓库治理设置。
- 设置环境变量 `CHY_KUBE_CONTEXT` 及环境 Secret `KUBECONFIG_B64`。后者为经核准的专用 kubeconfig 的单行 Base64，证书与 CA 需内联。Base64 只用于传输，建议改用云平台 OIDC 联邦和短期凭据。部署任务只在临时文件中解码并在结束时清理。
- 部署身份仅作用于 `chy`，需要读取与创建 Job，读取、监听和更新 Deployment、ReplicaSet，读取及创建或更新 Service、PDB、HPA、NetworkPolicy。按集群上 kubectl 的实际操作授予 get、list、watch、create、patch、update 并通过准入策略限制可用镜像和挂载。无需管理 Secret、命名空间和集群角色的权限。
- 发布 runner 必须能到达 Kubernetes API。私有集群请将 deploy job 改为独立、临时、仅运行获批部署的内网 runner，禁止将集群控制面直接开放给互联网。按集群版本调整 workflow 中的 kubectl 版本。
- 生产接入前在预发布环境演练首次安装、配置失效、滚动失败、数据库恢复与账务核对。CI 的离线验证不覆盖云账号权限、真实数据库切换、生产流量或上游 SLA。
