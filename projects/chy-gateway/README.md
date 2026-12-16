# chy · 多模型聊天与 API 网关

v1.4 采用模式三。用户可以在浏览器里与多个模型对话，开发者可以在控制台调试请求或直接调用 API。两个入口共用项目授权、模型路由、配额和预付费账本。聊天通过 Chat Completions 访问 DeepSeek、OpenAI 或 Claude，Claude Code 可通过 Anthropic Messages 接入。后端由 Go、PostgreSQL、Redis 和 Prometheus 组成，提供 15 个业务接口、4 个独立运行的服务以及迁移和账号同步任务。

**使用范围**　开发环境仅运行不联网的模拟模型。生产模板默认关闭全部真实渠道。必须逐项核实供应商对目标地区、终端用户、转售和数据处理的许可。部署服务本身不能获得中国大陆或其他地区的服务资格。OpenAI 使用 API 模型，Claude Code 使用 Anthropic 协议。个人订阅或登录会话不能作为模型账号。

## 本地启动

从仓库根目录进入 `projects/chy-gateway/`，以下命令均在此目录运行。若从源码体验离线版，请先执行 `python -B ops/build_preview.py chy-chat.html`。

**查看界面**　直接打开发行包中的 `chy-chat.html` 可离线体验。要核对网关路由和本地数据库扣款，打开 Docker Desktop 后双击 [start-local.cmd](start-local.cmd)，或在本目录执行 `python -B ops/start_local.py`。浏览器默认进入[聊天窗口](http://127.0.0.1:8787/#chat)。两种方式都使用预设回复，不会调用付费供应商。

**试一次跨模型对话**　在输入框下方选 GPT-6.3 Astra，发送“帮我规划一个周末旅行”。收到回答后，切到 Claude，追问“再简短一点”。切换从下一条消息生效，已生成的回答保留原模型标记。默认会把已完成的历史问答作为新请求的输入，切换供应商时也会一并发送并计入用量。只想发送新问题时，可在上下文设置中选择「仅发送本轮」。

**查看开发者功能**　从侧栏进入[开发者控制台](http://127.0.0.1:8787/#play)。也可以在[模型广场](http://127.0.0.1:8787/#models)选择模型，点击「聊天」开启新对话，或点击「调试」单独发送 API 请求。用请求编号查看「用量与账单」，在「运营验证」中执行多模型采样。详见[聊天与控制台说明](docs/console.md)、[八个模型与账号目录核验](docs/model-catalog.md)及[成本、计费与收益验证](docs/business-verification.md)。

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
go build -o chy ./cmd/chy
```

集成测试需要设置 `CHY_TEST_DATABASE_URL` 和 `CHY_TEST_REDIS_URL` 指向一次性独立测试库。缺少环境变量时，对应测试跳过。测试会创建数据、同步目录和处理全局结算队列，严禁使用业务数据库。CI 使用 Linux 的 `go test -race -p 1`。发布流程在仓库根目录的 `.github/workflows`，解压或迁移工程时保留它与 `chy-gateway` 的上下级关系。

## 生产边界

- 普通会话由当前浏览器按环境、网关地址和项目保存。临时对话不写入浏览器会话列表，网关照常计量。当前版本使用项目钱包，尚未提供面向公众的用户登录、用户间会话隔离、跨设备同步、会员订阅或在线支付。
- Chat 支持单候选文本请求。Messages 支持文本、客户端工具和计数。尚未覆盖所有 CLI 版本、图像、文件及供应商托管收费工具。
- 生产 API 必须只允许可信入口访问。入口先移除客户端地区头，再写入已校验的终端地区。示例 Ingress 本身不提供地区识别。
- 管理服务使用 OIDC。财务入账要求可信系统提供唯一凭证并同时通过 mTLS、URI SAN 和独立令牌校验。支付渠道验签、人工复核和退款审批由外部业务流程处理。
- 真实上下游模型 ID、费率、合同、OIDC、证书、备份、集群和 GitHub 环境凭据由环境配置提供。迁移命令只用于首次安装与校验现有版本，已有未登记的数据库需要先做迁移评审。
