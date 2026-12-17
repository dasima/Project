# chy · 多模型聊天与 API 网关

v1.6 采用模式三。用户可以在浏览器里与多个模型对话，开发者可以在控制台调试请求或直接调用 API。两个入口共用项目授权、模型路由、配额和预付费账本。聊天通过 Chat Completions 访问 DeepSeek、通义千问、MiniMax、Grok、OpenAI 或 Claude，Claude Code 可通过 Anthropic Messages 接入。后端由 Go、PostgreSQL、Redis 和 Prometheus 组成，提供 15 个业务接口、4 个独立运行的服务以及迁移和账号同步任务。

**使用范围**　开发环境仅运行不联网的模拟模型。生产模板默认关闭全部真实渠道。必须逐项核实供应商对目标地区、终端用户、转售和数据处理的许可。部署服务本身不能获得中国大陆或其他地区的服务资格。OpenAI 使用 API 模型，Claude Code 使用 Anthropic 协议。个人订阅或登录会话不能作为模型账号。

[模型选择与路由](#模型选择与路由) · [本地启动](#本地启动) · [调用链路](#调用链路) · [交付导航](#交付导航) · [文件索引](#文件索引)

## 模型选择与路由

聊天和开发者 API 共享 `GET /v1/models` 返回的项目目录。可在聊天输入框下方搜索「千问」、MiniMax、Grok 或模型 ID。请求只携带公开 ID，服务端按[生产账号配置](config/accounts.production.json)选取获准的上游账号和模型。MiniMax 示例为 `minimax-m4` → `MiniMax-M4`，DeepSeek 示例为 `deepseek-flash` → `deepseek-flash`。

本地配置含 15 个模拟聊天模型。六家供应商各自的环境变量、千问北京业务空间和上游模型名见[账号配置](docs/accounts.md)与[目录核验](docs/model-catalog.md)。更新已有演示环境时，在本目录重新运行 `docker compose -p chy-console up --build -d` 并重启本机客户端，确保同步模型和演示授权。

### 一次请求怎样找到供应商

以 `chy-gpt` 为例，[生产模板](config/accounts.production.json)将它映射到渠道 `openai-main` 的 `gpt-6.3-astra`。配置中的 `provider: openai` 对应[注册表](internal/provider/registry.go)里的 [OpenAI 适配器](internal/provider/openai.go)。网关从服务端环境变量读取该渠道的凭据，客户端无法指定上游网址或密钥。生产模板中的渠道须先完成授权、定价和启用。

```mermaid
flowchart TD
  Client[聊天或 API 传入公开模型 ID] --> Catalog[核对项目、地区、合同、价格和本机账号]
  Catalog --> Router{可用渠道}
  Router -->|全部熔断| Stop[新请求返回 503，重复请求查原单]
  Router -->|有候选| Tier[取优先级数值最小的可用层]
  Tier --> Select[按策略选一个账号及其采购价]
  Select --> Gate[按供应商和模型组限流]
  Gate -->|生成| Hold[检查幂等键并预留余额]
  Gate -->|只计数| Call[注册表选择适配器，调用一次]
  Hold -->|通过| Call
  Call --> Health[记录本实例的渠道健康与耗时]
  Call -->|生成| Bill[释放预留、异步结算或转复核]
```

| 顶层 `routing.strategy` | 同一优先级内如何选择 |
| --- | --- |
| `priority` | 默认选路由 ID 最小者，稳定复现原有顺序。 |
| `weighted` | 按各账号 `routes[].weight` 随机分流，省略权重按 1 计算。 |
| `cost` | 根据预估输入、最大输出及各账号采购单价，选择预计采购费用最低的渠道。最终按实际用量结算。 |
| `latency` | 先采集各渠道的实际请求耗时，再优先选择近期成功请求平均耗时较短的渠道。 |

**切换边界**　同一个公开 ID 的多个账号必须对应同一供应商和上游模型。每次只发送一次，失败影响后续请求。两份新模板都采用 `priority`，连续 3 次渠道故障后冷却 30 秒。旧配置省略 `routing` 时保持原排序并关闭熔断。健康状态只在当前 API 实例内生效，重启会清空。详细配置和双账号示例见[账号路由策略](docs/accounts.md#多账号路由与熔断)。

**从哪里改**　更换模型 ID、账号、价格或策略，修改 `CHY_CONFIG` 指向的快照。调整供应商的协议差异，查看下方[供应商适配文件](#供应商适配)。改变账号选择规则，查看[路由文件](#账号路由)。新增供应商还要同步更新配置校验、目录核验工具和对应测试。

## 本地启动

从仓库根目录进入 `projects/chy-gateway/`，以下命令均在此目录运行。若从源码体验离线版，请先执行 `python -B ops/build_preview.py chy-chat.html`。

**查看界面**　直接打开发行包中的 `chy-chat.html` 可离线体验。要核对网关路由和本地数据库扣款，打开 Docker Desktop 后双击 [start-local.cmd](start-local.cmd)，或在本目录执行 `python -B ops/start_local.py`。浏览器默认进入[聊天窗口](http://127.0.0.1:8787/#chat)。两种方式都使用预设回复，不会调用付费供应商。

**试一次跨模型对话**　在输入框下方选 GPT-6.3 Astra，发送“帮我规划一个周末旅行”。收到回答后，切到 Claude，追问“再简短一点”。切换从下一条消息生效，已生成的回答保留原模型标记。默认会把已完成的历史问答作为新请求的输入，切换供应商时也会一并发送并计入用量。只想发送新问题时，可在上下文设置中选择「仅发送本轮」。

**查看开发者功能**　从侧栏进入[开发者控制台](http://127.0.0.1:8787/#play)。也可以在[模型广场](http://127.0.0.1:8787/#models)选择模型，点击「聊天」开启新对话，或点击「调试」单独发送 API 请求。用请求编号查看「用量与账单」，在「运营验证」中执行多模型采样。详见[聊天与控制台说明](docs/console.md)、[15 个模型与账号目录核验](docs/model-catalog.md)及[成本、计费与收益验证](docs/business-verification.md)。

### 单独启动网关

在含有 `compose.yaml` 的模块目录执行。需要支持 Linux 容器的 Docker Compose v2 和 Python 3.9 以上版本。首次运行会下载基础镜像和依赖。

```bash
docker compose up --build -d
python ops/smoke.py
```

测试会检查密钥签发与吊销、入账凭证重放、两种协议的普通和流式调用、免费计数、重复请求、结算流水和四个 Prometheus 采集目标。通过后可打开 [Prometheus 目标列表](http://127.0.0.1:9090/targets)。停止用 `docker compose down`，保留本地数据。端口被占用时按[本地手册](docs/local.md)覆盖。无需真实 API 账号。

## 调用链路

![推理与结算流程](docs/request-flow.png)

[技术架构与时序图](docs/architecture.md)包含系统边界、请求时序、失败处理和 CI/CD 四张 Mermaid 图。上游调用期间不持有数据库事务。确认用量后先保存结算事件，再完成客户端响应。遇到用量未知的断流或超时，保留预留并等待核对，禁止自动重放。

## 交付导航

| 目标 | 对应文件 |
|---|---|
| 评审技术选型及数据库方案 | [技术选型与 PostgreSQL、MySQL 对比](docs/technology-selection.md) |
| 查看接口、字段、鉴权和错误码 | [OpenAPI 3.1](spec/openapi.json) · [客户端指南](docs/clients.md) |
| 配置账号、模型别名、价格、优先级和项目授权 | [账号手册](docs/accounts.md) · [生产配置模板](config/accounts.production.json) |
| 调整各供应商和模型组的请求速率、并发与跨项目共享上限 | [限流配置、流程和 Redis Hash Tag](docs/rate-limiting.md) |
| 审查资金、幂等与访问权限 | [数据库结构](internal/store/schema.sql) · [五角色授权](ops/grants.sql) · [核查 SQL](monitoring/checks.sql) |
| 开发、调试、复现验收 | [运行说明](docs/local.md) · [验收记录](docs/verification.md) · [端到端测试](ops/smoke.py) |
| 部署及发布 | [Kubernetes 部署手册](docs/deployment.md) · [Kustomize](deploy/k8s/kustomization.yaml) · [GitHub Actions](../../.github/workflows/chy-gateway.yml) |
| 监控与分析 | [指标与 PromQL](docs/monitoring.md) · [Grafana 看板](monitoring/grafana-dashboard.json) · [告警规则](monitoring/rules.yml) |
| 扩缩容、滚动回退、备份和故障恢复 | [容灾手册](docs/disaster-recovery.md) · [演练脚本](ops/drill.py) · [发布脚本](deploy/release.sh) |

## 构建与测试

```bash
go mod verify
go vet ./...
go test -count=1 -p 1 ./...
python -B -m unittest discover -s ops -p "test_*.py"
go build -o chy ./cmd/chy
```

集成测试需要设置 `CHY_TEST_DATABASE_URL` 和 `CHY_TEST_REDIS_URL` 指向一次性独立测试库。缺少环境变量时，对应测试跳过。测试会创建数据、同步目录和处理全局结算队列，严禁使用业务数据库。CI 使用 Linux 的 `go test -race -p 1`。发布流程在仓库根目录的 `.github/workflows`，解压或迁移工程时保留它与 `chy-gateway` 的上下级关系。

## 生产边界

- 普通会话由当前浏览器按环境、网关地址和项目保存。临时对话不写入浏览器会话列表，网关照常计量。当前版本使用项目钱包，尚未提供面向公众的用户登录、用户间会话隔离、跨设备同步、会员订阅或在线支付。
- Chat 支持单候选文本请求。Messages 支持文本、客户端工具和计数。尚未覆盖所有 CLI 版本、图像、文件及供应商托管收费工具。
- 生产 API 必须只允许可信入口访问。入口先移除客户端地区头，再写入已校验的终端地区。示例 Ingress 本身不提供地区识别。
- 管理服务使用 OIDC。财务入账要求可信系统提供唯一凭证并同时通过 mTLS、URI SAN 和独立令牌校验。支付渠道验签、人工复核和退款审批由外部业务流程处理。
- 真实上下游模型 ID、费率、合同、OIDC、证书、备份、集群和 GitHub 环境凭据由环境配置提供。迁移命令只用于首次安装与校验现有版本，已有未登记的数据库需要先做迁移评审。

## 文件索引

以下列出项目文件和仓库级流水线。供应商与路由模块直接展开，其他目录可按需展开。新增、移动或删除文件时请同步维护本表，CI 会执行索引检查。

### 供应商适配

`internal/provider/`

| 文件 | 职责 |
| --- | --- |
| [provider.go](internal/provider/provider.go) | 定义适配器接口、账号、请求、用量和错误类型，替换真实模型 ID，统一执行单次 HTTP 调用，限制超时、重定向和响应大小，提取对账编号。 |
| [registry.go](internal/provider/registry.go) | 将六个生产供应商名称映射到实现，配置校验与请求分发共用这份名单。 |
| [openai.go](internal/provider/openai.go) | 指定 GPT 的 Chat Completions 端点，使用 max_completion_tokens 设置输出上限。 |
| [deepseek.go](internal/provider/deepseek.go) | 指定 DeepSeek 端点，为当前纯文本聊天关闭思考输出。 |
| [anthropic.go](internal/provider/anthropic.go) | 处理 Claude 的认证、Messages、工具和 count_tokens，并在 Chat 与 Messages 之间转换普通和流式内容。 |
| [qwen.go](internal/provider/qwen.go) | 校验通义千问业务空间 ID，选择百炼共享域名或北京业务空间专属域名。 |
| [minimax.go](internal/provider/minimax.go) | 指定 MiniMax 中国站端点和输出上限，识别 HTTP 成功响应中的业务错误。 |
| [xai.go](internal/provider/xai.go) | 指定 Grok 端点，只有总量能核对时才补计单列的推理 Token。 |
| [compatible.go](internal/provider/compatible.go) | 实现五家兼容供应商共用的 Chat Completions 请求、JSON 和流式解码，以及用量一致性校验。 |
| [stream.go](internal/provider/stream.go) | 对 SSE 行和事件设置大小限制，解析事件并编码下游帧。 |
| [mock.go](internal/provider/mock.go) | 生成本地预设回答和模拟用量，不发出网络请求。 |
| [provider_test.go](internal/provider/provider_test.go) | 验证请求转换、协议异常、取消、客户端写失败、禁止跳转和上游错误信息隔离。 |
| [registry_test.go](internal/provider/registry_test.go) | 核对允许的供应商、注册表查找及各家对账编号响应头的提取与过滤。 |
| [compatible_test.go](internal/provider/compatible_test.go) | 检查千问工作空间、兼容模型的普通与流式响应、异常用量及无效路由拒绝。 |
| [anthropic_test.go](internal/provider/anthropic_test.go) | 检查 Claude 双向消息转换、工具、计数、流式事件顺序和缓存用量。 |
| [mock_test.go](internal/provider/mock_test.go) | 验证演示回复、对话历史、取消及模拟用量。 |

### 账号路由

`internal/router/`

| 文件 | 职责 |
| --- | --- |
| [router.go](internal/router/router.go) | 校验策略与熔断参数，从已授权候选中选择一条路由，返回原数组下标和一次性结果记录对象。 |
| [priority.go](internal/router/priority.go) | 跳过熔断渠道，筛选优先级数值最小的可用层，用路由 ID 确定稳定顺序。 |
| [weighted.go](internal/router/weighted.go) | 将同级账号的权重划分成区间，随机抽取一个区间并返回对应账号。 |
| [cost.go](internal/router/cost.go) | 按预估输入与输出上限比较采购成本，使用大整数防止单价乘 Token 数溢出。 |
| [latency.go](internal/router/latency.go) | 优先采集缺少样本的渠道，比较近期成功耗时，降低近期失败渠道的顺序。 |
| [health.go](internal/router/health.go) | 按供应商、渠道和实际模型共享健康记录，保证每次选路只汇报一次，维护耗时移动平均值。 |
| [circuit_breaker.go](internal/router/circuit_breaker.go) | 统计连续故障，执行冷却、半开单请求探测和恢复，隔离旧请求迟到的结果。 |
| [router_test.go](internal/router/router_test.go) | 验证策略、权重边界、成本溢出、样本过期、渠道隔离、并发探测和恢复。 |

### 其他模块与交付文件

<details>
<summary>根目录 · 构建与本地启动</summary>

| 文件 | 职责 |
| --- | --- |
| [README.md](README.md) | 项目入口，汇总本地启动步骤、架构说明和各文件职责。 |
| [.gitattributes](.gitattributes) | 统一源码换行，指定 Windows 脚本的 CRLF 和 PNG 的二进制处理方式。 |
| [.gitignore](.gitignore) | 排除本机构建的网关程序与离线预览文件。 |
| [chy-gateway.yml](../../.github/workflows/chy-gateway.yml) | 仓库级 GitHub Actions 工作流，运行测试、部署清单校验和模拟联调，按触发条件发布镜像与部署。 |
| [go.mod](go.mod) | 声明 Go 模块路径、工具链版本和依赖版本。 |
| [go.sum](go.sum) | 保存依赖模块的校验值，供 Go 下载时核对内容。 |
| [Dockerfile](Dockerfile) | 编译静态网关程序，将二进制文件和 CA 证书装入以非 root 用户运行的镜像。 |
| [.dockerignore](.dockerignore) | 限定 Docker 构建上下文，排除测试文件、环境变量文件和密钥材料。 |
| [compose.yaml](compose.yaml) | 编排本地 PostgreSQL、Redis、初始化任务、四个服务及 Prometheus。 |
| [start-local.cmd](start-local.cmd) | Windows 启动入口，切换到项目目录后调用本地启动脚本。 |

</details>

<details>
<summary>config · 模型、渠道和项目授权</summary>

| 文件 | 职责 |
| --- | --- |
| [accounts.local.json](config/accounts.local.json) | 本地模拟目录，定义演示模型、价格、模拟路由、默认选路策略和模型组限额。 |
| [accounts.production.json](config/accounts.production.json) | 生产配置模板，预填上游密钥引用、模型映射、路由策略和熔断参数，账号默认关闭，价格和项目授权待配置。 |

</details>

<details>
<summary>cmd/chy · 进程入口</summary>

| 文件 | 职责 |
| --- | --- |
| [main.go](cmd/chy/main.go) | 启动 API、管理、财务和结算服务，或执行 migrate、sync、seed 任务，装配账号、路由器、数据库及健康检查。 |
| [main_test.go](cmd/chy/main_test.go) | 使用临时证书检查财务服务双向 TLS、客户端身份和角色启动参数。 |

</details>

<details>
<summary>internal/inference · 推理与账务</summary>

| 文件 | 职责 |
| --- | --- |
| [server.go](internal/inference/server.go) | 注册推理和查询接口，校验项目密钥和地区，统一处理 HTTP 与流式错误。 |
| [catalog.go](internal/inference/catalog.go) | 从 PostgreSQL 获取符合项目、地区、合同和价格要求的候选，并与本机配置交叉检查，提供去重模型列表、查余额和查单。 |
| [routing.go](internal/inference/routing.go) | 从候选提取不含密钥的路由信息，取回完整账号与采购价，区分渠道故障、用户错误及下游断开。 |
| [generate.go](internal/inference/generate.go) | 组织解析、选路、限流、预留、上游调用和完成记账，在结束流式响应前确认用量已保存。 |
| [limit.go](internal/inference/limit.go) | 通过 Redis Lua 管理项目和可选共享模型组的 RPM 与并发租约，查询使用独立额度。 |
| [billing.go](internal/inference/billing.go) | 处理幂等比对、余额预留、出站前授权复查、采购成本、用量和待结算事件。 |
| [integration_test.go](internal/inference/integration_test.go) | 通过真实 PostgreSQL 和 Redis 验证推理、权限、幂等、扣款及查单。 |
| [failure_test.go](internal/inference/failure_test.go) | 注入上游拒绝、断流和异常返回，核对释放预留、待结算或转复核等账务状态。 |
| [group_integration_test.go](internal/inference/group_integration_test.go) | 用两个网关实例验证同组跨项目限额、不同供应商隔离及最终结算。 |
| [limit_test.go](internal/inference/limit_test.go) | 验证 Redis 并发租约在过期后的回收和再次准入。 |
| [routing_test.go](internal/inference/routing_test.go) | 检查渠道故障分类和账号、路由、采购价的一致性。 |
| [routing_integration_test.go](internal/inference/routing_integration_test.go) | 验证多账号目录去重、429 后切换、全熔断查重、备用采购成本、只扣一次及拒绝新单时不预扣。 |

</details>

<details>
<summary>internal/store · 持久化和配置</summary>

| 文件 | 职责 |
| --- | --- |
| [accounts.go](internal/store/accounts.go) | 严格校验 JSON 配置，从同一快照加载账号与路由策略，按事务同步渠道、路由、价格和授权。 |
| [accounts_test.go](internal/store/accounts_test.go) | 验证供应商与模型组映射、权重和策略校验、旧配置兼容，以及数据库同步和回滚。 |
| [migrate.go](internal/store/migrate.go) | 使用事务锁执行内嵌数据库迁移并核对已登记的版本和校验值。 |
| [schema.sql](internal/store/schema.sql) | 定义租户、项目、密钥、模型、路由、价格、钱包、流水、请求、用量及结算队列等表、约束、索引和计价函数。 |
| [seed.go](internal/store/seed.go) | 初始化本地演示租户、项目、密钥、模型授权和钱包。 |

</details>

<details>
<summary>internal/control · 项目管理与财务接口</summary>

| 文件 | 职责 |
| --- | --- |
| [server.go](internal/control/server.go) | 注册管理和财务接口，校验身份与角色，控制事务并记录审计事件。 |
| [projects.go](internal/control/projects.go) | 处理项目创建与查询、密钥签发与撤销，并校验写操作的幂等性。 |
| [billing.go](internal/control/billing.go) | 查询用量与账本，按外部交易编号幂等确认充值并更新钱包。 |
| [validate.go](internal/control/validate.go) | 校验请求参数、请求体和报表时间范围，签发并验证分页游标。 |
| [control_test.go](internal/control/control_test.go) | 检查参数解析、分页防篡改、报表范围及管理与财务接口的凭据隔离。 |
| [identity_test.go](internal/control/identity_test.go) | 验证 OIDC 身份令牌以及租户和用户标识的提取。 |
| [postgres_test.go](internal/control/postgres_test.go) | 在 PostgreSQL 中验证跨租户隔离、项目和密钥管理、充值及审计记录。 |

</details>

<details>
<summary>internal/request · 推理请求校验</summary>

| 文件 | 职责 |
| --- | --- |
| [request.go](internal/request/request.go) | 严格解析 JSON，校验聊天参数并生成规范化请求，估算预留所需的输入量。 |
| [messages.go](internal/request/messages.go) | 校验 Anthropic Messages 和计数请求的内容块、工具、缓存及生成参数。 |
| [request_test.go](internal/request/request_test.go) | 用协议样例和模糊测试验证请求规范化、工具数据保留和非法输入拒绝。 |

</details>

<details>
<summary>internal/observe · 指标采集</summary>

| 文件 | 职责 |
| --- | --- |
| [observe.go](internal/observe/observe.go) | 记录 HTTP 请求、限流结果、上游耗时、首次输出延迟及 Token 用量等 Prometheus 指标。 |
| [queue.go](internal/observe/queue.go) | 在结算进程定时查询队列积压、最老任务和待复核请求，供 Prometheus 读取。 |
| [observe_test.go](internal/observe/observe_test.go) | 检查流式响应、路由和模型标签、配额指标及队列快照。 |

</details>

<details>
<summary>internal/settle · 异步结算</summary>

| 文件 | 职责 |
| --- | --- |
| [worker.go](internal/settle/worker.go) | 按租约领取结算事件，核算费用、更新钱包和账本，并处理重试及异常复核。 |
| [worker_test.go](internal/settle/worker_test.go) | 验证进程停止、扣费和解冻、过期租约隔离及异常订单转入复核。 |

</details>

<details>
<summary>console · 聊天界面与开发者控制台</summary>

| 文件 | 职责 |
| --- | --- |
| [index.html](console/index.html) | 定义页面骨架、导航、对话框和脚本加载顺序。 |
| [app.js](console/app.js) | 初始化控制台，加载模型和余额，处理页面导航、模型筛选及接口调试。 |
| [style.css](console/style.css) | 定义全局布局、导航和开发者控制台各组件的响应式样式。 |
| [chat.js](console/chat.js) | 管理聊天会话、模型选择、输入草稿、消息渲染和停止生成。 |
| [chat.css](console/chat.css) | 设置会话侧栏、消息区、输入框和模型菜单的布局与样式。 |
| [chat-transport.js](console/chat-transport.js) | 组装多轮请求，解析流式输出，查询结算结果并支持离线演示。 |
| [chat-markdown.js](console/chat-markdown.js) | 转义模型输出，渲染 Markdown 段落、列表、表格和可复制的代码块。 |
| [verify.js](console/verify.js) | 处理模型验证操作、报告导入与导出，展示稳定性、费用及收益数据。 |
| [verify.css](console/verify.css) | 设置验证面板、统计摘要和模型明细表的样式。 |
| [sample.json](console/sample.json) | 提供离线预览使用的模拟业务验证报告。 |
| [art.js](console/art.js) | 内嵌通用图标和供应商品牌标志的 SVG 数据。 |
| [openai.svg](console/openai.svg) | OpenAI 品牌图标源文件。 |
| [claude-color.svg](console/claude-color.svg) | Claude 彩色品牌图标源文件。 |
| [deepseek-color.svg](console/deepseek-color.svg) | DeepSeek 彩色品牌图标源文件。 |
| [BRAND-LICENSE.md](console/BRAND-LICENSE.md) | 保留 LobeHub 品牌图标的 MIT 许可声明。 |
| [ICON-LICENSE.md](console/ICON-LICENSE.md) | 保留 Lucide 界面图标的 ISC 许可声明。 |

</details>

<details>
<summary>spec · 接口契约</summary>

| 文件 | 职责 |
| --- | --- |
| [openapi.json](spec/openapi.json) | 用 OpenAPI 3.1 描述推理、项目管理和内部财务接口的鉴权、请求、响应及示例。 |

</details>

<details>
<summary>deploy · 发布流程</summary>

| 文件 | 职责 |
| --- | --- |
| [release.sh](deploy/release.sh) | 校验目标集群，执行迁移与配置同步，检查滚动发布状态，失败时尝试恢复原有 Pod 模板。 |
| [test-release.sh](deploy/test-release.sh) | 用模拟 kubectl 离线验证发布顺序、失败处理和回滚行为。 |

</details>

<details>
<summary>deploy/jobs · 一次性任务</summary>

| 文件 | 职责 |
| --- | --- |
| [migrate.yaml](deploy/jobs/migrate.yaml) | 定义执行 PostgreSQL 结构迁移的 Kubernetes Job。 |
| [sync.yaml](deploy/jobs/sync.yaml) | 定义将模型、账号、路由和项目授权同步到数据库的 Kubernetes Job。 |

</details>

<details>
<summary>deploy/k8s · Kubernetes 服务</summary>

| 文件 | 职责 |
| --- | --- |
| [kustomization.yaml](deploy/k8s/kustomization.yaml) | 汇总四个服务、网络策略和自动扩缩容配置，并对各 Deployment 应用公共补丁。 |
| [api.yaml](deploy/k8s/api.yaml) | 部署推理 API，定义服务端口和 Pod 中断预算。 |
| [admin.yaml](deploy/k8s/admin.yaml) | 部署项目管理服务，定义管理接口、指标端口和 Pod 中断预算。 |
| [finance.yaml](deploy/k8s/finance.yaml) | 部署内部充值确认服务，定义服务端口和 Pod 中断预算。 |
| [worker.yaml](deploy/k8s/worker.yaml) | 部署异步结算进程，定义指标服务和 Pod 中断预算。 |
| [pod-defaults.yaml](deploy/k8s/pod-defaults.yaml) | 统一设置滚动更新策略、容器安全限制、退出宽限期和健康探针。 |
| [scaling.yaml](deploy/k8s/scaling.yaml) | 为推理 API 和结算进程设置基于 CPU 与内存的水平扩缩容策略。 |

</details>

<details>
<summary>deploy/network · 网络隔离</summary>

| 文件 | 职责 |
| --- | --- |
| [kustomization.yaml](deploy/network/kustomization.yaml) | 单独组织网络策略，供发布脚本在任务和应用启动前应用。 |
| [policies.yaml](deploy/network/policies.yaml) | 规定基础网络访问范围，以及推理、管理、财务服务各自允许的流量。 |

</details>

<details>
<summary>deploy/optional · 可选集群组件</summary>

| 文件 | 职责 |
| --- | --- |
| [ingress.example.yaml](deploy/optional/ingress.example.yaml) | 提供公网推理入口示例，说明可信边缘如何处理用户地区请求头。 |
| [servicemonitor.yaml](deploy/optional/servicemonitor.yaml) | 为 Prometheus Operator 定义各服务指标端点的发现与采集方式。 |

</details>

<details>
<summary>monitoring · 监控与账务巡检</summary>

| 文件 | 职责 |
| --- | --- |
| [prometheus.yml](monitoring/prometheus.yml) | 指定本地 Compose 服务的采集目标、采集周期和告警规则文件。 |
| [rules.yml](monitoring/rules.yml) | 定义服务不可用、接口错误、上游失败、响应变慢与结算积压等告警。 |
| [rules-test.yml](monitoring/rules-test.yml) | 为 Prometheus 告警规则提供模拟时间序列和预期触发结果。 |
| [render-operator.sh](monitoring/render-operator.sh) | 将同一份告警规则转换为 Prometheus Operator 的 PrometheusRule 资源。 |
| [grafana-dashboard.json](monitoring/grafana-dashboard.json) | 提供可导入 Grafana 的接口、模型性能与结算监控面板。 |
| [checks.sql](monitoring/checks.sql) | 只读核对钱包、账本、预留和结算状态，查找队列异常、待核成本及即将到期的渠道。 |

</details>

<details>
<summary>ops · 本地工具、运营验证和回归测试</summary>

| 文件 | 职责 |
| --- | --- |
| [start_local.py](ops/start_local.py) | 启停独立的 Compose 演示环境，等待服务就绪后启动本地控制台并按需打开浏览器。 |
| [console.py](ops/console.py) | 提供本地静态页面和受限接口代理，在服务端管理访问凭据。 |
| [build_preview.py](ops/build_preview.py) | 将页面资源、模拟模型目录和示例报告打包成可离线打开的单页 HTML。 |
| [discover_models.py](ops/discover_models.py) | 核对配置中的上游模型 ID，可选择只读查询供应商模型目录。 |
| [verify_business.py](ops/verify_business.py) | 在预算范围内逐项验证调用、扣费和收益，也可用供应商账单离线复核成本。 |
| [check_demo_ledger.py](ops/check_demo_ledger.py) | 读取本地数据库记录，独立核对演示报告中的请求、扣费和采购成本。 |
| [smoke.py](ops/smoke.py) | 在本地模拟环境端到端检查管理接口、推理、结算及 Prometheus 指标。 |
| [drill.py](ops/drill.py) | 在独立演示环境中暂停并恢复结算进程和 Redis，验证故障期间的扣费与恢复行为。 |
| [grants.sql](ops/grants.sql) | 为 PostgreSQL 的推理、管理、财务、结算和配置同步角色分别授予所需权限。 |
| [test_chat_markdown.cjs](ops/test_chat_markdown.cjs) | 检查 Markdown 排版、代码保真、未完成的流式片段及 HTML 转义。 |
| [test_chat_transport.cjs](ops/test_chat_transport.cjs) | 离线测试多轮请求、流式解析、取消操作和结算结果查询。 |
| [test_chat_ui.cjs](ops/test_chat_ui.cjs) | 在浏览器中回归测试本地和离线聊天界面的模型切换、对话与费用展示。 |
| [test_readme.py](ops/test_readme.py) | 检查本索引的文件链接、说明和重复项，在 Git 工作区核对已跟踪文件是否有遗漏。 |
| [test_console.py](ops/test_console.py) | 测试代理访问范围、凭据隔离、离线预览、演示账本及容灾演练使用的模型目录。 |
| [test_discover_models.py](ops/test_discover_models.py) | 模拟供应商目录，验证分页、精确匹配、错误处理和敏感信息保护。 |
| [test_verify_business.py](ops/test_verify_business.py) | 离线验证预算限制、费用取整、余额偏差检测及供应商账单复核。 |

</details>

<details>
<summary>docs · 设计、接入与运维手册</summary>

| 文件 | 职责 |
| --- | --- |
| [architecture.md](docs/architecture.md) | 说明系统边界、推理交互流程、失败处理及账务状态变化。 |
| [request-flow.png](docs/request-flow.png) | 展示推理请求在网关、上游和结算模块之间的流转。 |
| [accounts.md](docs/accounts.md) | 说明账号、价格、模型组与项目授权的配置、同步和撤销步骤。 |
| [model-catalog.md](docs/model-catalog.md) | 列出模型映射，说明如何核对账号可用模型及按授权范围上线。 |
| [clients.md](docs/clients.md) | 提供聊天接口、Anthropic 原生接口及 Claude Code 的接入和排错示例。 |
| [console.md](docs/console.md) | 介绍模型选择、聊天上下文、会话管理及开发者控制台操作。 |
| [local.md](docs/local.md) | 介绍本地启动、端口、演示身份、端到端验收与停止步骤。 |
| [business-verification.md](docs/business-verification.md) | 说明如何验证上游稳定性、采购成本、计费与利润，并用账单复核。 |
| [rate-limiting.md](docs/rate-limiting.md) | 解释供应商和模型组配额隔离、Redis 同槽设计及限流故障处理。 |
| [technology-selection.md](docs/technology-selection.md) | 结合钱包并发扣费和数据一致性要求，比较 PostgreSQL 与 MySQL。 |
| [deployment.md](docs/deployment.md) | 说明 Kubernetes 环境准备、生产配置、发布验收及 GitHub Actions 接入。 |
| [monitoring.md](docs/monitoring.md) | 说明指标含义、PromQL 查询、告警配置与监控验收步骤。 |
| [disaster-recovery.md](docs/disaster-recovery.md) | 提供故障定位、扩缩容、版本回退、数据库及区域恢复的操作步骤。 |
| [verification.md](docs/verification.md) | 记录各版本已验证的范围和上线前待核验的事项。 |

</details>
