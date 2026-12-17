# 部署、日常操作和验收

## Windows 单机

使用 Windows x64、Docker Desktop 的 Linux 容器和 Compose v2。查询 Git 变更时主机还需要可从 PATH 执行的 Git。打包版运行无需 Go。改源码需 Go 1.24+。压缩包包含 Go 依赖和 Linux amd64 模拟器，不含 Docker 镜像。首次使用 Compose 需要镜像已缓存或有下载条件。先确认 Docker 虚拟磁盘所在分区有足够空间。

在包含 `go.mod` 的根目录打开 PowerShell。默认用随机口令创建独立 PG16 练习库，API 与两个 Worker 同进程。首次使用快捷演示登录仅限可信的个人电脑。共享的 Windows 主机请直接使用密码模式。

```powershell
.\start-team.cmd -Mode eval
.\start-team.cmd
```

启动完成后按控制台地址进入 [团队工作台](http://127.0.0.1:8936/)。默认 Host 校验要求精确使用 `127.0.0.1:8936`。快捷登录会允许同机访问者使用管理员身份。`Ctrl+C` 停止前台程序，`.\start-team.cmd -Mode stop` 仅停止团队数据库容器，保留卷。启动脚本只在本进程临时设置环境变量。若本机禁止运行 PS1，可用 CMD 包装脚本，其执行策略只针对所启动的一个 PowerShell 进程。

| 要做什么 | 在根目录执行 |
|---|---|
| 三种方案离线评测，无需数据库 | `.\tracepilot-eval.exe -split all -variant ABC -gate` |
| 已运行练习库，只迁移和初始化 | `.\start-team.cmd -Mode init -UseRunningDB` |
| 使用真实密码，启动 API 和 Worker | `.\start-team.cmd -Mode all` |
| 拆成两个进程 | 先执行 `.\start-team.cmd -Mode init`，然后在两个终端分别运行 `.\start-team.cmd -Mode api` 和 `.\start-team.cmd -Mode worker` |
| 从源码调试 | 在任一启动模式后添加 `-Source`，或在 IDE 中启动 `./cmd/api`，工作目录选项目根目录 |
| 新阶段集成测试 | `.\start-team.cmd -Mode test`，需要 Go 和 Git。创建并清理随机测试库，第二阶段独立库另用 `.\start-lab.ps1 -Mode test` |
| 监控组件与模拟器 | `.\start-team.cmd -Mode monitor`，等待 Loki 就绪，参见 [监控部署](monitor/README.md) |
| 监控总览 | 监控网络就绪后用 `.\start-team.cmd -Mode grafana`。仪表盘见 [可观测性](observability/README.md) |
| 全链路演练 | 团队演示版和监控环境运行后，使用 `.\deployments\check-monitor.ps1 -Mode direct`。再将 direct 改成 mcp 可检查子进程路径 |
| 备份及恢复 | 按 [备份指南](BACKUP.md) 分别生成、校验归档并恢复到独立空库 |

`check-monitor.ps1` 会在 gateway 下创建 5 个新任务，写入虚构监控记录和 Git 演练提交。它检查每个报告的状态、请求号、窗口、指标、手册和发布证据，不使用快照兜底。请在单机演示环境使用，避免和其他演练抢占同一秒的时间窗。

### 目录和身份

- 原版数据库为 `127.0.0.1:55483/tracepilot_lab`。团队库为 `127.0.0.1:55484/tracepilot_team`，卷名 `tracepilot-team_teamdata`。
- `runtime/team-password.txt` 保存数据库初始化口令。`runtime/team-accounts.json` 保存三个本机演示账号首次生成的口令。脚本使用安全随机数并以仅新建方式写入，数据库只存 bcrypt 哈希。账号文件是明文，应限制目录访问权限。禁止分享、提交或打包 runtime 中的凭据和备份。
- 同一台电脑解压到新路径后若卷已存在，脚本会保护原库。优先从原目录启动，或执行 `.\start-team.cmd -ConfigDir '原项目的绝对路径\runtime'`。只复制 ZIP 到另一台机器不会携带任何账号或旧任务。修改账号文件不会重设已存在的密码。
- 迁移从 [核心 DDL](../design/sql/001_core.sql) 开始，叠加 [账号和授权](../migrations/006_team.sql)、[评测结构](../phase4/benchmark/store.go) 和 [1024 维向量](../phase5/vectorstore/005_vectors.sql)。迁移内嵌在程序，按需执行。仅使用专用数据库。部署前先备份，不要直接在生产库运行教学初始化。

## 内网密码模式

[配置模板](team.example.ps1) 的每项都映射到环境变量。只把模板复制到自己的私有目录再修改。外部数据库使用 `TP_TEAM_DATABASE_URL` 指向名为 `tracepilot_team` 的独立库，优先用证书验证服务端身份。API、Worker 需保持相同的模型、单价、连接器与向量版本。账号首次初始化可用 `TP_ADMIN_PASSWORD`、`TP_DEVELOPER_PASSWORD` 和 `TP_REVIEWER_PASSWORD` 注入三个不同的随机口令，每个 12 至 72 字节。初始化后可移除注入值。内网应使用独立部署，不应把带快捷登录的个人演示库直接共享出去。

```powershell
$env:TP_TLS_CERT = 'D:\private\tracepilot.crt'
$env:TP_TLS_KEY = 'D:\private\tracepilot.key'
.\tracepilot-api.exe -mode all -addr '10.0.0.20:8936'
```

将示例 IP 替换为主机实际内网地址，证书 SAN 必须覆盖它。访问时使用相同的 HTTPS 主机名与端口。应用在非回环监听时强制 HTTPS 并阻止演示登录。防火墙只允许团队网段，限制 `/metrics` 的访问。团队指标是无认证的全库聚合。Grafana 的匿名查看配置、模拟器、Git 练习库和四个监控端口仅供本机虚构数据演练。内网不得重用匿名监控配置。

### 模型与预算

默认同时关闭外部聊天和 Embedding。开启 `TP_ENABLE_LIVE=1` 还需要设置 `TRACEPILOT_ENDPOINT`、`TRACEPILOT_MODEL` 和按需注入 `TRACEPILOT_KEY`。地址必须是完整的 `/chat/completions` 路径。用户还要在任务中勾选真实模型。单任务最多 5 次模型、6 次工具、60 秒执行时间，输入预算按本地估算值 16384 限制。预算不是供应商账单硬上限。

输入、输出每百万 Token 单价分别配置为 `TP_INPUT_PRICE`、`TP_OUTPUT_PRICE`，两者均留空表示未知。`TP_CURRENCY` 接受 CNY 或 USD。启动时校验、按任务冻结，调用结束后在 `steps.cost` 与 `steps.currency` 保存已知费用。模型未返回用量时保持空值。监控页按币种分别汇总，已知费用只代表下限。脚本、Embedding、独立评委及缓存价格不计入聊天模型账单。

`TP_ENABLE_EMBED=1` 会让手册和查询文本进入配置的向量接口，服务启动时可能为新文档生成向量。请按 [向量库说明](../phase5/vectorstore/README.md) 配置 1024 维模型、重建索引再切换。手册、问题和证据只可发送到获准接收数据的模型端点。

### 检查和排错

```powershell
Invoke-RestMethod http://127.0.0.1:8936/healthz
(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:8936/metrics).Content
docker compose -f deployments/observability/compose.yml stop
docker compose -f deployments/monitor/compose.yml stop
```

健康检查确认数据库连通。运行监控里的四个连接器另行探活，Prometheus 的 `up` 才表示采集成功。`waiting_review` 表示模型请求可能已经计费，先核对上游记录再决定是否继续。`409` 可由幂等键与输入冲突、审批序号过期或文档版本冲突触发。`429` 表示当前配额不足。监控任务收到 `502/503` 时检查 Loki 就绪、模拟器、Jaeger、Prometheus 抓取和 Git，避免把采集故障误认为系统健康。
