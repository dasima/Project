# chy 多模型聊天与 API 网关 · 技术架构与交互流程

本实现按项目预付费。应用持有 chy 项目密钥，只有推理进程持有模型供应商的 API 凭据。一个 Go 程序通过启动参数分为四个独立服务、两个生产 Job 及一个本地初始化命令。四个服务可以分别扩容和发布。数据库负责幂等与资金一致性，Redis 只承担短期限流。

## 1. 模块与部署边界

### 模式三的两个入口

```mermaid
flowchart LR
  Chat[浏览器聊天窗口] <-->|普通会话| History[(浏览器本地存储)]
  Chat -->|模型 ID 与选定的问答历史| Web[本机客户端服务 8787]
  Dev[开发者调试台] -->|单次请求| Web
  Web -->|项目密钥与幂等键| A[chy-api]
  SDK[直接接入的应用或 SDK] -->|项目密钥与幂等键| A
  A -->|授权、价格与本机账号| Policy[可用性与账号路由策略]
  Policy -->|限流和生成请求预留| Route{协议分发}
  Route -->|本地演示| Mock[模拟上游]
  Route -->|真实授权项目| Adapter[供应商协议适配]
  A <-->|共用一个项目钱包| DB[(PostgreSQL)]
  A -->|流式回复与请求编号| Web
  Web -->|按请求编号核账| A
  Web -->|回复及本轮用量| Chat
```

[聊天工作区](../console/chat.js)管理草稿、会话和逐轮模型选择。[请求模块](../console/chat-transport.js)把当前模型 ID 与上下文打包成一次流式请求。[本机服务](../ops/console.py)持有项目凭据，向 API 转发白名单内的请求。浏览器不会接触上游账号。独立离线文件直接使用示例数据，不经过图中的网关。

每轮发送时锁定模型。用户在生成途中换模型时，正在生成的回复仍归属于原模型。多轮模式只把成功的历史问答发给新模型，历史输入参与本轮计费。临时对话跳过浏览器存储，保留网关计费。详细行为见[客户端说明](console.md)。

### 网关生产部署

以下是网关的部署边界。本机客户端只监听回环地址，未作为公网多用户服务发布。

```mermaid
flowchart TB
  C[应用或 Claude Code] --> E[可信入口 · HTTPS 和终端地区校验]
  E --> A[chy-api · 8080]
  O[管理用户] -->|OIDC| M[chy-admin · 8080]
  F[财务确认系统] -->|mTLS 和服务令牌| B[chy-finance · 8080]
  A --> R[(Redis · 按供应商和模型组控制 RPM 和并发)]
  A -->|项目授权、价格版本、预留、用量| D[(PostgreSQL 主库)]
  A --> Router[实例内路由和熔断]
  Router -->|选中一个获准账号| P{协议适配}
  P -->|Chat Completions| DS[DeepSeek API]
  P -->|Chat Completions| GPT[OpenAI API]
  P -->|Chat Completions| QW[阿里云百炼 · 通义千问]
  P -->|Chat Completions| MM[MiniMax 中国站]
  P -->|Chat Completions| XA[xAI · Grok]
  P -->|Messages 或 count_tokens| CL[Anthropic API]
  M -->|项目、密钥、账单| D
  B -->|凭证去重和入账| D
  W[chy-worker] <-->|领取事件、结算、回收超时预留| D
  J[migrate 与 sync] --> D
  CFG[账号清单 ConfigMap] --> J
  CFG --> A
  SEC[供应商 Secret] --> A
  PR[Prometheus] -. 抓取 9090 .-> A
  PR -.-> M
  PR -.-> B
  PR -.-> W
  G[Grafana] --> PR
```

| 模块 | 实现入口 | 职责及故障边界 |
|---|---|---|
| 启动与生命周期 | [cmd/chy](../cmd/chy/main.go) | 解析角色，校验开发与生产配置，启动业务和监控监听，收到终止信号后停止接收新请求并排空 |
| 推理接入 | [inference](../internal/inference/server.go) | 根据项目密钥 HMAC 摘要定位租户，校验项目和密钥状态，限制请求体为 1 MiB |
| 分组限流 | [limit.go](../internal/inference/limit.go) | 使用 Redis Lua 检查项目在所选供应商及模型组内的额度和可选的跨项目上限，查询单独计数 |
| 参数与协议 | [request](../internal/request/request.go) | 校验 JSON 重复字段、角色、工具、最大输出及模型上下文，补齐默认值并生成规范化请求 |
| 授权目录 | [catalog.go](../internal/inference/catalog.go) | 查询符合地区、项目、价格和合同要求的候选，校验本机模型映射，列目录时按公开 ID 去重 |
| 账号路由 | [router.go](../internal/router/router.go) · [routing.go](../internal/inference/routing.go) | 从可用的最高优先层中按稳定顺序、权重、预计成本或耗时选择，按渠道和真实模型记录结果。详见[路由配置](accounts.md#多账号路由与熔断) |
| 上游适配 | [provider](../internal/provider/provider.go) | 固定供应商 HTTPS 地址，转换请求，解析 JSON 或 SSE，归一化用量。单次请求最长 180 秒，禁止重定向和自动重放 |
| 预留与记账 | [billing.go](../internal/inference/billing.go) | 以项目和幂等键抢占，锁定销售价，记录尝试、采购成本、用量和结算事件。禁止 API 角色直接调整总余额 |
| 租户与财务 | [control](../internal/control/server.go) | 管理面验证身份及角色，签发和吊销项目密钥，查询用量流水。财务面按外部凭证确认入账，单独监听和授权 |
| 后台结算 | [settle](../internal/settle/worker.go) | 以数据库租约领取事件，按原始价格扣款，释放剩余预留。回收未发起的超时请求，不能认定费用时交人工核对 |
| 配置与存储 | [store](../internal/store/accounts.go) | 受事务锁保护的首次迁移、版本校验、账号清单同步、模型授权及开发初始化 |
| 监控 | [observe](../internal/observe/observe.go) | 按路由模板、模型及结果统计 HTTP、首个输出、总耗时与 Token，worker 独立刷新队列指标 |

## 2. 一次推理如何完成

![模型路由、推理和结算流程](request-flow.png)

```mermaid
sequenceDiagram
  autonumber
  participant C as 客户端
  participant A as chy-api
  participant R as Redis
  participant D as PostgreSQL
  participant U as 已授权上游
  participant W as chy-worker
  C->>A: 项目密钥、模型别名、消息和幂等键
  A->>D: 校验密钥、租户及项目
  A->>D: 查项目模型、当前销售价与地区授权渠道
  A->>A: 核对模型映射，排除熔断渠道，按策略选一个账号
  break 所有渠道不可用
    A->>D: 生成请求只读核对项目幂等键
    A-->>C: 新请求 503，重复请求 409 并返回原编号
  end
  A->>R: Lua 同时检查项目分组与可选的全组 RPM、并发
  break 超限或 Redis 故障
    A-->>C: 返回 429 或 503，不预留、不出站
  end
  alt 仅计算输入 Token
    A->>U: 原生 count_tokens
    U-->>A: 输入估算
    A-->>C: 返回估算，不预留、不扣款
  else 生成请求
    A->>D: 事务一，插入 requests 并按可用余额冻结
    alt 幂等键重复或余额不足
      D-->>A: 回滚，未发生供应商调用
      A-->>C: 409 和原编号，或 402
    else 成功预留
      A->>D: 再查授权，原子更新 running 并插入 attempt
      A->>U: 使用服务端凭据调用一次
      opt SSE 流式输出
        U-->>A: 增量输出
        A-->>C: 逐帧刷新，暂缓成功终帧
      end
      U-->>A: 最终结果和用量
      A->>A: 记录渠道结果与耗时，本次请求不再转发
      A->>D: 事务二，写成本、用量、pending 和 outbox
      D-->>A: 提交完成
      A-->>C: JSON 正文或流式成功终帧
    end
  end
  A->>R: 释放并发，若未进入上游调用则归还共享 RPM
  opt 已提交结算事件，异步处理
    W->>D: 领取事件并提交 30 秒租约
    W->>D: 复核价格，解冻、扣费、写流水和完成标记
    C->>A: 用 X-Request-Id 查结算状态
    A->>R: 使用独立查询额度
    A-->>C: 返回状态、用量、预留与实扣
  end
```

**账号与协议。** [路由器](../internal/router/router.go)只接触渠道名称、模型、价格和策略等元数据，返回候选下标。[推理服务](../internal/inference/routing.go)据此取回同一条路由的账号与采购价。[适配器注册表](../internal/provider/registry.go)按供应商选择协议实现，五个兼容供应商共用 [Chat Completions 处理](../internal/provider/compatible.go)，[Anthropic](../internal/provider/anthropic.go)处理 Messages 和计数。渠道健康只影响之后的请求，已发出的调用不会改用第二个账号重发。

**并发和频率。** Redis 使用服务端时钟、60 秒滚动窗口和 240 秒并发租约。每个项目按供应商和模型组分别限流，生成与计数各自计数。可选的全组限额合并所有项目的生成和计数请求。查询使用独立的项目额度。详见[分组限流手册](rate-limiting.md)。

**幂等。** 所有实例共享同一 PostgreSQL 约束。Chat 必须传幂等键，原生 Messages 省略时以本次请求 ID 作为键。重试应保留原键。冲突时当前 HTTP 请求仍有独立的跟踪编号，错误体中的编号指向原始生成请求。

**事务边界。** 上游网络调用期间不持有数据库事务。按项目唯一键抢占失败时比较协议、beta 标记及规范化请求的 HMAC，区分重复和同键异体。首次出站前再次核实渠道有效期、项目、密钥和授权。流式正文可以提前到达，只有用量事务提交后才发送 `[DONE]` 或 `message_stop`。完成发送与完成扣款分开，客户端可读到短暂的 `pending`。

## 3. 失败、断流与资金状态

```mermaid
flowchart TD
  X[请求已预留 · held] --> Y{是否已登记供应商尝试}
  Y -->|过期且确认无尝试| L[released · 全额解冻]
  Y -->|已登记| Z{结果与用量}
  Z -->|已确认拒绝且无用量| L
  Z -->|超时、断流且无可信用量| H[review · 保留预留并核对]
  Z -->|有可信用量| Q[pending · 同事务写入结算事件]
  Q --> T{Worker 复核价格与预留}
  T -->|用量缺失或金额超限| H
  T -->|实扣不超过预留| S[settled · 释放全额预留并扣实费]
  T -->|暂时失败| V{达到重试上限}
  V -->|否| Q
  V -->|是| H
  S --> A[正额写入唯一 charge，零额不写流水]
```

| 触发条件 | 客户端行为 | 服务端处理 |
|---|---|---|
| 入站鉴权失败、地区不符、无项目授权 | 按 401 或 403 排查 | 出站前拒绝，不写尝试 |
| 超过当前项目分组或全组配额、Redis 不可用 | 按 429 退避或按 503 暂停 | 不放行新调用 |
| 供应商明确拒绝，如 400 或 429 | 先查原编号，供应商限额映射为 503 | 记录尝试失败并解冻，不盲目切换渠道 |
| 已产生输出后断流 | 流中可能有 error，缺失成功终帧也按失败处理 | 有可信用量仍结算，否则进入 review。不会自动重发 |
| 上游成功但结果写库失败 | 不交付成功终帧，查询原编号 | 留存 running 凭据，超过 5 分钟后由 worker 转入复核 |
| worker 丢失租约 | 按原编号查询 | 过期后其他实例可重新领取，原实例无法凭旧租约确认。累计 8 次失败进入死信或复核 |

核账时以 `request_id` 关联 `requests → attempts → routes → channels`，再核对 `usage_records`、`outbox` 和 `ledger`。若供应商返回受支持格式的请求头编号，会写入 `attempts.provider_request_id`。无编号时需结合渠道、调用时间和供应商账单取证。未确认费用前不得手工按零结算或盲目重新发送。当前版本未开放人工调账和退款 API。

## 4. 价格、钱包与收益核对

- 1 元等于 1,000,000 微元。每百万 Token 标价，同一次请求将输入与输出费用相加后统一向上取整。计算由 PostgreSQL 的 `chy.quote_micro` 完成，避免浮点误差。
- 预留使用保守的 UTF-8 字节和模板预算加最大输出量。该方法可能提前拒绝很长的文本或大型工具定义。计费只使用上游已确认的用量。缓存命中与缓存写入统一合并到输入，采购成本按配置的两档价格估算，供应商实际账单可能有差异。
- 例子中，本地输入每百万 Token 售价 10 元，输出 30 元，输入和输出各 1 Token，共 40 微元。余额 100 元，连续 4 次成功后余额应为 99.999840 元，冻结为 0。免费计数不入账。
- 收益分析按请求先汇总所有尝试成本，再关联一次客户实扣与退款。成本未知的请求单列。充值属于预收款，不能计入当期推理收入。可用[核账 SQL](../monitoring/checks.sql)定期检查钱包、冻结、积压和未知成本。

完整数据结构见 [18 张业务表及约束](../internal/store/schema.sql)。另有一张由迁移程序维护的 `schema_migrations`。生产运行账号按 [权限脚本](../ops/grants.sql) 分开管理。

## 5. 配置、发布和恢复

```mermaid
flowchart LR
  PR[提交或 PR] --> CI[Go 与集成测试、清单和告警校验]
  CI --> B[构建镜像并启动 Compose 冒烟]
  B -->|主分支| GH[GHCR 镜像摘要]
  GH -->|手动选择部署| ENV[production 环境]
  ENV --> C[校验集群与上版修订]
  C --> M[migrate 和 sync Job]
  M -->|成功| K[滚动更新四个 Deployment]
  M -->|失败| N[停止发布并核对配置]
  K --> T{滚动是否成功}
  T -->|否| U[尝试恢复已变更的旧修订]
  T -->|是| V[验证真实入口、指标和账单]
```

运行配置和数据库变更与应用镜像独立。首次上线需先创建 schema 并授权。更新账号通过完整清单同步和 API 滚动重启完成。回滚应用不会自动撤销价格、配置、数据库或密钥变化。详细操作见[部署](deployment.md)、[监控](monitoring.md)和[灾备手册](disaster-recovery.md)。
