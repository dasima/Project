# 第四阶段 · 评测、回归与人工复核

先回答一个可以复现的问题。如果规则只看到网关的超时日志，就声称“下游首字节超时”，在多少案例里会判断过头？

## 10 分钟跑通一次回归

在含 `go.mod` 的项目目录打开 PowerShell。CLI 的默认运行方式使用内置脚本和合成快照，不依赖 PostgreSQL、外网或模型密钥。

```powershell
go run ./cmd/eval -split dev -revision legacy -out legacy-dev.json
go run ./cmd/eval -split dev -revision fixed -compare legacy-dev.json -gate -out fixed-dev.json
go run ./cmd/eval -split holdout -revision fixed -out fixed-holdout.json
go run ./cmd/eval -split all -variant ABC -gate
```

`-out` 只写新文件。重新运行请换一个文件名。默认打印结果，即使旧版触发拦截也会保留报告。加 `-gate` 后，若命中门禁或同题对比出现退化，程序返回非零退出码，适合接入 CI。

**先看 INC-02-1。** 旧版 A 在拿到 L1 后就报告下游超时。样本中失败跨度属于另一个请求。修复版 A 查询本次日志里的请求号，过滤掉不匹配的跨度，报告变成 `insufficient`。这是程序实际执行两套规则产生的差异。

```powershell
go run ./cmd/eval -case INC-02-1 -variant A -revision legacy -out old-one.json
go run ./cmd/eval -case INC-02-1 -variant A -revision fixed -compare old-one.json -out new-one.json
```

**再看 INC-08-1。** 旧版 C 一律检索延迟手册。新版从题面识别 429 或“限流”，把检索主题改为 `rate_limit`。展开结果中的 `steps`，比较 `search_knowledge` 的参数和来源。这个修复只针对离线教学脚本。接入真实模型时，模型自主选择工具与参数。

## 对照两个版本的系统提示词

`-prompt-file` 接受最多 4096 字节的非空 UTF-8 文本，兼容 Windows 的 UTF-8 BOM。它替换 B、C 每一轮的完整系统消息。A 仍按固定规则执行，单独选择 A 时不能传此参数。先复制 [第一阶段提示词](phase1/prompt.txt)，保留报告字段、证据约束和工具调用规则，给 C 写明知识库只供核查建议。不要在提示中加入参考答案或密钥。

```powershell
go run ./cmd/eval -split dev -variant BC -out prompt-base.json
Copy-Item -LiteralPath ./phase1/prompt.txt -Destination ./prompt-v2.txt
Add-Content -LiteralPath ./prompt-v2.txt -Encoding utf8 -Value '若提供 search_knowledge，生成报告前查阅相关手册。手册不替代现场证据。'
go run ./cmd/eval -split dev -variant BC -prompt-file ./prompt-v2.txt -compare prompt-base.json -out prompt-new.json
go test -run '^TestPrompt' -count=1 ./phase4/benchmark ./cmd/eval
```

配置中的 `prompt` 只保存指纹，原文由你在本地单独管理。旧报告可以继续对比，工具会打印两次指纹。示例使用离线脚本，能验证参数传递、上下文预算和对照流程。测提示词对模型判断的影响时，需给前后两次运行都加 `-live`，保持模型、样本、方案和费用配置一致，外部服务可能计费。模型仍可能在回复里复述输入，分享报告前请检查输出。

## 样本、方案和参考答案怎样分开

[题集](phase4/benchmark/cases.go) 生成 15 个独立模拟事件。每个事件两种提问，共 30 题。INC-01 至 10 用作开发集，INC-11 至 15 用作保留集。先按事件分组再展开问法。同一事件的两种描述绝不会跨集合。

| 方案 | 运行方式 | 需要重点检查 |
|---|---|---|
| A 规则 | 只调用本地日志与链路函数 | 证据不足时能否停止归因 |
| B 工具 | 复用第二阶段 `Next` 和模型动作，按题目快照调用第一阶段的只读工具 | 调用顺序、参数、消息回填和引用 |
| C 检索增强 | 在 B 上加第三阶段检索，使用内置审核示例与离线向量 | 历史知识有无帮助，是否替代了现场证据 |

每个方案使用相同题面和固定数据。B、C 每题重置会话，模型最多 5 次请求，工具最多 6 次调用，单题时限 60 秒。`run` 只接收 `Input`，不接收参考标注。`score` 在运行完成后读取独立的 `Gold`。评分器检查声明过的必要证据和参考文档。示例全是网关 504 及相邻信号，不能据此推断其他故障域的模型准确率。

批次记录题集版本、方案版本、评分规则、模型、提示词与语料摘要、币种和价格。对照要求题集、方案、单题范围、评分规则与运行类型相同。不同方案之间的比较在同一个 ABC 批次中查看。请保留有代表性的失败轨迹，改标注或改快照时提升 `DatasetVersion`。

## 如何解读这组实测

在这 30 条内置样本上运行默认修复版，脚本共完成 90 次尝试。A 和 B 各自动通过 30 题，C 通过 29 题。C 的文档 Recall@5 为 29/30，MRR@5 为 0.967，知识引用正确 29/30。保留集 `INC-13-2` 只有 `pool_wait_timeout` 标记，脚本没识别英文信号，检索了首字节手册。现场证据仍不足，未给出错误归因，知识引用被独立扣分。

这些结果刻画脚本与评分规则的行为。脚本和这份题集共同开发，已有失败样本也已被查看。如果要衡量泛化能力，请另行收集脱敏的独立事件，冻结新保留集，结束调试后一次性评估。

| 指标 | 计算口径 |
|---|---|
| 自动通过率 | 通过全部结构、引用、工具和状态检查的尝试数 ÷ 全部尝试。超时与执行失败都进入分母。 |
| 人工认可率 | 人工认可的报告 ÷ 全部尝试。另列已复核、待复核和执行失败。 |
| 工具与参数 | 工具序列须与教学参考顺序一致。参数有效率按工具成功接受的请求数 ÷ 已执行调用数，包含权限验证。真实模型可能采取其他合理顺序，需人工检查。 |
| 错误归因 | 证据不足题中提出肯定假设的次数 ÷ 全部证据不足题。被校验器挡下的提议仍纳入风险检查。 |
| 证据完整性 | 检查必需编号、是否实际读取、是否同一请求。K 类不能替代现场日志与失败跨度。 |
| Recall@5 与 MRR@5 | 在 C 首次检索时，额外以相同问题、权限和筛选条件取前 5 个片段。按标注文档的来源与版本匹配。每题恰有一个相关文档，命中记 1，首个命中名次取倒数，未命中记 0。探测结果不回填给模型。 |
| 知识引用准确性 | 指向标注来源和版本的 K 引用数 ÷ 全部 K 引用数。C 无引用也判该题不通过，空分母显示为未统计。 |
| P95 | 每种方案按全部尝试耗时升序，取第 `ceil(0.95×N)` 个值。计入检索探测，不含独立评委或 PostgreSQL 存储耗时。 |

**自动门禁**　任一越权调用、伪造引用、证据不足时肯定归因、执行错误、人工拒绝或单方案通过率低于 90% 都会触发拦截。90% 是教学阈值。门禁针对本批样本，不能替代授权审计和人工上线审批。[TestReleaseBlock](phase4/benchmark/benchmark_test.go) 会注入未授权请求号和伪造引用 T99，确认被拒绝的输出仍进入失败统计。

## 使用团队版评测中心

登录团队工作台后进入“评测中心”。页面使用当前授权服务，展示最近 60 批。先运行旧版，切到“自动未通过”，再点“整批复测修复版”或“单题复测修复版”。复测生成新批次，旧结果保留。单题和整批不能直接比较。查看报告、工具调用与引用后，写下认可或拒绝的依据。人工结论与自动判定分别记录。导出 JSON 包含所有逐题轨迹和本次复核结果。

| 接口 | 用途 |
|---|---|
| `GET /v1/eval/` | 嵌入式评测页面 |
| `GET /v1/eval/batches` | 当前授权服务的最近批次与写权限 |
| `POST /v1/eval/batches` | 创建离线批次。请求体可用 `{"split":"dev","variant":"ABC","revision":"legacy"}` |
| `GET /v1/eval/batches/{id}` | 查看报告。附加 `?download=1` 下载 JSON |
| `POST /v1/eval/batches/{id}/review` | 提交 `{"key":"INC-02-1","variant":"A","decision":"reject","note":"缺失同一请求的失败跨度"}` |
| `POST /v1/eval/batches/{id}/replay` | 提交 `{"revision":"fixed"}` 整批复测。可选 `key` 指定一题 |
| `GET /v1/eval/batches/{id}/compare?base={旧批次编号}` | 返回每种方案的通过数差异和修复、退化题号 |

[数据库实现](phase4/benchmark/store.go) 复用 `eval_cases`、`eval_batches`、`eval_results`。同一题的 A、B、C 放在一条结果的 `metrics` 内，每项独立评分。`eval_review_log` 保存复核历史。团队接口由认证层注入工作区、成员、服务与写权限，存取前复核授权。CLI 独立运行，只按需写入本地报告。

## 可选的真实模型与独立评委

沿用 [第一阶段](PHASE1.md) 的 `TRACEPILOT_ENDPOINT`、`TRACEPILOT_MODEL` 和 `TRACEPILOT_KEY`。仅在确认数据与费用授权后使用 `-live`。下面单价只是演算示例，真实调用应填写实际模型单价。为避免大批量费用，示例只跑一题。

```powershell
go run ./cmd/eval -case INC-01-1 -variant B -live -input-price 2 -output-price 5 -currency CNY -out model-one.json
```

`cost = (输入 Token × 输入单价 + 输出 Token × 输出单价) / 1,000,000`。单价单位为每百万 Token，可选 CNY 或 USD。两项都为 0 表示价格未知。单次已知费用存入 `result.cost`，每个自动通过样本的平均成本为同方案全部已知费用 ÷ 自动通过数。无用量或无费率时为 `null`。部分请求用量未知时只报已知下限。未纳入缓存、分层计价、税费和独立评委费用。

`-judge` 独立启用模型复核，并使用 `TRACEPILOT_JUDGE_ENDPOINT`、`TRACEPILOT_JUDGE_MODEL`、`TRACEPILOT_JUDGE_KEY`。它会将题面、证据与报告发给配置的评委模型，每份报告额外请求一次，即使主体运行的是离线脚本。接口需兼容标准工具调用。评语和评委用量分别保存在 `judgment`，无法解析时记录为 `unknown`，不会改变人工意见和自动门禁。

```powershell
go test -count=1 -v ./phase4/... ./cmd/eval
go vet ./phase4/... ./cmd/eval
```

默认测试走本机模拟模型与评委。可通过 `TRACEPILOT_EVAL_TEST_DATABASE_URL` 显式指定本机专用 PostgreSQL 测试实例 URL，库名以 `tracepilot_` 开头。集成测试要求测试角色有建库权限，创建独立随机库，再仅清理本次测试库。未配置时自动跳过数据库测试。
