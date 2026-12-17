# 多模型网关的稳定性、采购成本、计费与收益验证

[验证程序](../ops/verify_business.py)通过 chy 的 HTTP 接口执行一批小额文本请求，并从同一测试项目的请求状态和钱包独立复算扣款。只使用 Python 3.9 以上标准库。请在模块目录运行，使用专用项目，测试期间暂停该项目的其他消费和充值。每次测试用不同的输出文件名，程序拒绝覆盖已有报告。

## 1. 本地运行

按[本地运行说明](local.md)启动 Compose，并确认 API 和 worker 已就绪。以下命令对每家供应商各选一个模型，分别发出 3 次模拟调用。

```bash
python -B ops/verify_business.py --model gpt-6.3-astra --model claude-sonnet-5-5 --model deepseek-v4-pro --model qwen3.7-plus --model minimax-m4 --model grok-4.6 --samples 3 --output local-probes.json
```

默认目标为 `http://127.0.0.1:8080`，可通过 `CHY_API_PORT` 调整端口。未传 `--model` 时只测 `chy-mock`。本地模式只允许回环地址、内置演示密钥、演示项目和 `mock` 渠道。JSON 顶层的 `mode` 为 `mock`，模型名和价格均用于验证流程。**本地成功率、延迟和利润只能反映模拟链路，无法证明真实供应商的可用性、成本或盈利。**

可单独运行[离线单元测试](../ops/test_verify_business.py)，无需启动服务。

```bash
python -B -m unittest discover -s ops -p "test_verify_business.py" -v
```

### 直接核对本地数据库

如果要先对上一节的本地报告逐笔复核，可使用[数据库核账脚本](../ops/check_demo_ledger.py)。在产生报告的同一套演示库运行以下命令。使用原始 Compose 默认项目时省略第一行，使用控制台启动器时保留。脚本通过只读事务检查每次调用的 Token、采购成本、结算、实际扣款和流水条数，支持成功完成的模拟报告。

```powershell
$env:COMPOSE_PROJECT_NAME = 'chy-console'
python -B ops/check_demo_ledger.py local-probes.json
```

## 2. 经授权的真实上游

在真实环境进行下列操作会产生费用。

1. 使用已核准地区与用途的账号，核实支持的模型、协议和价格，按[账号手册](accounts.md)完成渠道、项目授权、同步及网关发布。测试清单必须与运行中的网关版本一致，测试中不要调价。以人民币微元填写每百万 Token 的采购价和销售价。
2. 在受信终端通过密钥管理工具注入专用测试项目的 `CHY_PROJECT_KEY`。脚本只向指定 HTTPS 网关提交项目密钥，不读取供应商密钥，不跟随重定向，不允许伪造地区请求头。操作前确认管理范围、预算和专用测试钱包，避免与现场流量混用。
3. 下方为 Bash 示例。把 `CHY_BASE_URL` 和 `CHY_CONFIG` 指向真实网关根地址及对应的本地账号清单。将别名替换为该项目 `GET /v1/models` 实际可用的别名。`--live` 将产生真实费用。

```bash
python -B ops/verify_business.py --live --base-url "$CHY_BASE_URL" --config "$CHY_CONFIG" --model chy-gpt --model chy-claude --model chy-deepseek --samples 3 --interval 2 --max-tokens 32 --budget-micro 1000000 --fee-bps 60 --overhead-micro 10 --output live-probes.json
```

每个模型顺序发一次，随后轮换，最多 100 次生成请求。固定消息内容为 `Reply only OK.`，每次使用全新的幂等键。`--samples` 默认 3，`--max-tokens` 默认 32、最大 1024，`--interval` 为额外等待秒数。`--timeout` 是单次 HTTP 套接字超时，默认 60 秒。`--settle-timeout` 在本地默认等待异步结算 70 秒，在真实项目默认 15 秒。模型目录、余额或结算查询遇到 HTTP 429 时在截止时间内每隔 2 秒重查。生成请求不会被重发。计数、查账和探针都受项目限流约束。大样本应适当增加间隔或使用配置有独立额度的测试项目。

预检先核对公开模型、币种、销售价格和有效路由。对每次请求，按固定提示的网关预留估算和最大输出量，计算销售预留与所有候选采购估算的最大值。总和须同时满足预算和钱包余额。示例 `1000000` 表示 1 元。**预检预算只约束本次程序的计划值。** 模板估算、缓存价、推理 Token、调价及上游特殊计费规则可能导致实际账单偏离，应另在供应商账户设置硬性支出上限。

若发现扣款不符、成本待定、余额不足、限流或单次费用超出估算，程序停止提交后续请求。超时不会自动重发。保留 `request_id` 和 `idempotency_key`，按[故障恢复手册](disaster-recovery.md)处理未确认请求。报告仅记录受控字段，不记录回复正文或凭证。报告含采购费率与请求标识，应存放在运营者受限目录中。

## 3. 如何解读 JSON

报告会打印到标准输出，指定 `--output` 时也写入新文件。`summary` 汇总整批结果，`models` 按模型分别汇总，`requests` 保留逐次证据。`planned` 与 `summary.attempted` 的差为未执行数。`stop_reason` 记录提前停止原因。

| 验证项 | 字段和判定 |
|---|---|
| 稳定性 | `succeeded / attempted` 表示收到了有效的 200 响应、非空文本、正确模型与用量的比例。`errors` 汇总 HTTP、超时、协议及连接异常。`p50_ms`、`p95_ms` 为成功样本的完整 HTTP 延迟，使用最近秩法，不含轮询结算时间。|
| 计费准确性 | 逐笔比对返回用量、请求状态、`expected_micro`、`charged_micro` 和预留上限。`wallet.ok` 要求关闭时冻结为零且期初减期末余额等于全部实扣。`summary.billing_ok` 同时要求逐笔和钱包核对成功。|
| 采购成本 | `estimated_cost_micro` 以确认用量和配置采购价估算。若同一别名有多条不同采购价的候选渠道，保守地取该次请求的最高估算。`cost_source` 为 `configured`、`invoice` 或 `unknown`。成本待定时总成本和总利润返回 `null`。|
| 收益 | `revenue_micro` 使用已确认的实际扣款。`gross_profit_micro` 等于实扣减去采购成本。`gross_margin` 为毛利与实扣的比值，零收入时为 `null`。`net_profit_micro` 额外扣除每次分摊费用与按销售额计提的手续费。`profitable` 表示样本在给定成本假设下是否为正，整批验收失败时汇总结论为 `null`。|

金额均为整数微元。输入、输出两项相加后再统一向上取整，计算式为 `(输入量 × 输入单价 + 输出量 × 输出单价 + 999999) // 1000000`。例中 `--fee-bps 60` 表示 0.6% 手续费，每笔向上取整。`--overhead-micro 10` 为每次尝试另分摊 10 微元。两项默认均为 0。未计入的税费、退款、汇率差额、闲置服务器和人工开支仍会影响企业实际净利润。

退出码 0 表示计划全部执行、每次生成成功、计费核对通过且有成本数据。即使样本亏损也能通过核账。退出码 1 表示测试有失败、提前停止或存在待核查结果。退出码 2 表示参数、前置环境或报告落盘出现问题。运行中若最后写文件失败，已完成的报告仍会输出到标准输出。

每个请求都经过网关、网络和供应商，测得的是端到端稳定性。若要定位单独上游，结合[监控手册](monitoring.md)按 `provider` 与 `model` 查询 `chy_provider_calls_total`、`chy_provider_duration_seconds` 和 `chy_provider_first_output_seconds`。小样本适合验证连通性，长期 SLA 需在不同时段持续采样。估算业务收益时应按真实长短输入、缓存比例和模型流量权重复核。

## 4. 用供应商账单重新核算

从专用测试项目导出每个网关请求对应的供应商请求号和实际路由，可用以下只读查询。由有权限的运营者绑定租户、项目和本次测试请求 UUID 数组。渠道名称与供应商请求号共同用于区分账单。

```sql
SELECT q.request_id, a.attempt_no, c.name AS channel_name,
       a.provider_request_id, r.upstream_model, a.cost_micro AS estimated_cost_micro
FROM chy.requests q
JOIN chy.attempts a ON a.request_id = q.request_id
JOIN chy.routes r ON r.route_id = a.route_id
JOIN chy.channels c ON c.channel_id = r.channel_id
WHERE q.tenant_id = $1 AND q.project_id = $2 AND q.request_id = ANY($3::uuid[])
ORDER BY q.request_id, a.attempt_no;
```

在外部核对供应商明细、币种及汇率，按 **chy 请求 ID** 汇总该请求的所有上游尝试。保存为 `matched-invoice.json`。每个请求必须唯一，集合与原报告严格一致。下面仅展示一个请求的文件格式。

```json
{
  "currency": "CNY",
  "charges": [
    {"request_id": "bcf78a8f-e70e-4ce9-b494-c62ab452a672", "cost_micro": 216}
  ]
}
```

```bash
python -B ops/verify_business.py --reconcile live-probes.json --invoice matched-invoice.json --output reconciled.json
```

离线核对不会发出新请求。报告保留原估算，以导入金额重算成本和利润，`cost_delta_micro` 为导入金额减去原估算。工具验证匹配关系与金额格式，账单真实性和汇率由导入方负责。缺少供应商请求号、无法逐笔归属或只有组织汇总账单时，应继续保留估算口径，避免将未确认的费用填零。
