# 本地运行与端到端验收

[Compose](../compose.yaml) 提供一套隔离的开发环境。八个模型别名返回模拟文本，另保留固定回复 `OK` 的 `chy-mock` 供回归测试。不访问外部模型服务，所有金额均为模拟余额。首次构建需要联网下载公开容器镜像和 Go 依赖。请勿把真实密钥、生产数据库或真实财务凭据接入本地配置。[开发者控制台](console.md)使用独立的 `chy-console` Compose 项目。两种启动方式默认占用同一组端口，任选一种。

## 启动

安装支持 Linux 容器的 Docker Engine 或 Docker Desktop、Docker Compose v2 和 Python 3.9 以上版本。进入 `chy-gateway` 目录执行以下命令。Windows 使用 `python`，部分系统使用 `python3`。

```bash
docker compose config --quiet
docker compose up --build -d
docker compose ps -a
python ops/smoke.py
```

1. PostgreSQL 16 与 Redis 7 启动并执行健康检查。两者都没有对宿主机发布端口。
2. `migrate` 负责构建共享应用镜像并运行迁移，`sync` 同步 [本地模型配置](../config/accounts.local.json)，`seed` 创建演示租户、项目、密钥及首次模拟充值。三个一次性容器都应以退出码 0 结束。
3. `api`、`admin`、`finance`、`worker` 复用同一镜像，Prometheus 从内部网络拉取四个进程的指标。应用首次就绪后，首次抓取可能还需等待一个采集周期。
4. [冒烟测试](../ops/smoke.py) 只依赖 Python 标准库，只连接 `127.0.0.1`，会等待健康检查通过。测试失败返回非零退出码。单独启动应用且没有安装 Prometheus 服务时，可以执行 `python ops/smoke.py --skip-prometheus`，仍会检查 API 和 worker 的指标端点。

如已有本地应用镜像，可设置 `CHY_LOCAL_IMAGE` 为对应镜像名后运行 `docker compose up --no-build -d`。默认项目名为 `chy-local`，默认应用镜像为 `chy-gateway:local`。

## 地址与端口

| 服务 | 宿主机地址 | 可选环境变量 |
|---|---|---|
| 模型和项目 API | http://127.0.0.1:8080/v1/models | `CHY_API_PORT` |
| 租户管理 | http://127.0.0.1:8081/admin/v1/projects | `CHY_ADMIN_PORT` |
| 模拟入账 | http://127.0.0.1:8082/internal/v1/credits | `CHY_FINANCE_PORT` |
| Prometheus | http://127.0.0.1:9090/targets | `CHY_PROMETHEUS_PORT` |
| API 监控 | http://127.0.0.1:19090/metrics | `CHY_API_METRICS_PORT` |
| 管理监控 | http://127.0.0.1:19091/metrics | `CHY_ADMIN_METRICS_PORT` |
| 财务监控 | http://127.0.0.1:19092/metrics | `CHY_FINANCE_METRICS_PORT` |
| worker 监控 | http://127.0.0.1:19093/metrics | `CHY_WORKER_METRICS_PORT` |

端口冲突时请在同一个终端导出对应环境变量，然后启动 Compose 并运行测试。PowerShell 示例为 `$env:CHY_API_PORT = '18080'`，Bash 示例为 `export CHY_API_PORT=18080`。单独写入 Docker 的 `.env` 不会自动更新 Python 进程的环境。每个应用监控端口也可查询 `/livez` 和 `/readyz`。

## 本地演示身份

| 项目 | 公开的开发固定值 |
|---|---|
| 租户编号 | `10000000-0000-4000-8000-000000000001` |
| 项目编号 | `10000000-0000-4000-8000-000000000003` |
| 项目密钥 | `chy_local_only_demo_key` |
| 所有者身份 | `local\|owner` |
| 管理令牌 | `local-admin-token` |
| 财务令牌 | `local-finance-token` |
| 初始模拟余额 | 100 元，等于 100,000,000 微元 |

本地模式只允许 mock 账号，地区固定为 `DEMO`。真实环境需要独立数据库角色、OIDC、财务 mTLS、受信地区校验及获准的模型账号，详见 [部署手册](deployment.md)。开发固定凭据都是公开测试数据。

在 PowerShell 下可以直接查询模型或发起一次演示请求。

```powershell
$base = 'http://127.0.0.1:8080'
$headers = @{ Authorization = 'Bearer chy_local_only_demo_key' }
Invoke-RestMethod -Uri "$base/v1/models" -Headers $headers
$headers['Idempotency-Key'] = [guid]::NewGuid().ToString()
$body = @{
    model = 'chy-mock'
    messages = @(@{ role = 'user'; content = 'hello' })
    max_tokens = 32
} | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Post -Uri "$base/v1/chat/completions" -Headers $headers -ContentType 'application/json' -Body $body
```

使用 Bash 的调用示例见 [客户端接入指南](clients.md)。本地运行该指南时将 `CHY_BASE_URL` 设为 `http://127.0.0.1:8080`，`CHY_PROJECT_KEY` 设为上表的项目密钥。

## 验收范围与副作用

- 脚本检查四个服务的就绪状态、九个本地模型 ID、演示项目身份和未决预留。请勿同时使用演示项目发起其他调用。
- 管理接口创建或复用另一个本地测试项目，验证项目幂等、项目查询、临时密钥签发、列表脱敏与撤销。财务接口向该测试项目模拟充值 1,000 微元，同一凭证重放必须返回同一流水 ID。每次运行都会保留新的已撤销测试密钥及其审计记录。
- 在演示项目验证 Chat Completions 和 Anthropic Messages 的 JSON、SSE，测试 Token 计数及重复生成请求。每次生成模拟输入和输出各 1 Token，单次应扣 40 微元。共四次生成，余额净减少 160 微元。测试还会等待异步结算，并核对请求状态、用量、资金流水和剩余预留。
- 脚本读取指标端点，并查询 Prometheus，确认四个服务均为 UP。详细查询和看板见 [监控文档](monitoring.md)。

## 排查与停止

```bash
docker compose ps -a
docker compose logs --tail 100 migrate sync seed
docker compose logs --tail 100 api admin finance worker prometheus
docker compose down
```

`down` 会停止并移除本项目容器与 Compose 网络，保留 PostgreSQL 和 Prometheus 命名卷。再次启动不会自动重置余额、恢复已撤销的密钥或清空流水。需要全新环境时可以选择另一个 Compose 项目名并使用未占用的宿主机端口。
