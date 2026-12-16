# 模型目录与上游账号核验

[生产配置模板](../config/accounts.production.json)包含 8 个不同的上游模型。每个模型都可以用同名的 `model_id` 调用，另保留 3 个旧别名。每个别名需要独立的销售价格和项目授权。同一上游模型对应的别名共享模型组额度。

| 供应商 | 模板中的上游模型 ID | 旧别名的默认指向 | 生成协议 |
|---|---|---|---|
| OpenAI | `gpt-6.3-astra`、`gpt-6.2-astra`、`gpt-6.2-sol` | `chy-gpt` → `gpt-6.3-astra` | Chat Completions |
| Anthropic | `claude-sonnet-5-5`、`claude-opus-5-5`、`claude-haiku-5-5` | `chy-claude` → `claude-sonnet-5-5` | Messages，支持网关的 Chat 文本转换 |
| DeepSeek | `deepseek-flash`、`deepseek-v4-pro` | `chy-deepseek` → `deepseek-flash` | Chat Completions |

2026-12-16 核对的公开来源包括 [OpenAI 官方 SDK 的 ChatModel 定义](https://github.com/openai/openai-python/blob/main/src/openai/types/shared/chat_model.py)、[Anthropic 官方 SDK 的 ModelParam 定义](https://github.com/anthropics/anthropic-sdk-python/blob/main/src/anthropic/types/model_param.py)和 [DeepSeek 模型及价格说明](https://api-docs.deepseek.com/quick_start/pricing)。具体账号可能只能使用其中部分模型。目录变化后，以账号返回值、实际协议测试和采购合同为准。

## 一、核对模型列表

[目录检查工具](../ops/discover_models.py)使用 Python 3.9 以上版本的标准库。以下命令在网关工程目录运行。默认离线，不读取密钥、不发请求、不改配置，适合检查 ID 与路由。

```bash
python ops/discover_models.py
python ops/discover_models.py --provider openai
```

启用 `--live` 后，程序读取所选渠道的 `secret_ref` 环境变量。请使用受信配置，通过密钥管理系统注入相应凭据。工具会检查所选范围内的禁用渠道，便于上线前核验。不会调用生成接口、授予权限或自动启用渠道。只核对一个账号时使用 `--account`。

| 供应商 | 默认密钥变量 | 只读目录接口 |
|---|---|---|
| OpenAI | `CHY_PROVIDER_OPENAI_KEY` | [GET /v1/models](https://github.com/openai/openai-python/blob/main/src/openai/resources/models.py) |
| Anthropic | `CHY_PROVIDER_ANTHROPIC_KEY` | [GET /v1/models](https://github.com/anthropics/anthropic-sdk-python/blob/main/src/anthropic/resources/models.py)，使用 `after_id` 翻页 |
| DeepSeek | `CHY_PROVIDER_DEEPSEEK_KEY` | [GET /models](https://api-docs.deepseek.com/api/list-models) |

```bash
python ops/discover_models.py --live --provider openai
python ops/discover_models.py --live --account anthropic-main --timeout 10
python ops/discover_models.py --live --config config/accounts.production.json --require-listed
```

- JSON 输出中的 `provider_model_ids` 列出该账号返回的全部 ID，可能包含嵌入、音频或其他网关尚未支持的模型。`routes` 逐条对照配置的上游 ID。`listed=true` 仅确认目录中精确匹配，`false` 表示未列出，`null` 表示未核实。工具不会将 `gpt-6.3-astra` 自动改为其他版本。供应商有时只列出带日期的版本 ID，遇到未列出的别名时应查阅该账号的模型详情。
- `status=not_checked` 表示离线，`ok` 表示成功读取完整目录。`missing_key`、`invalid_key`、`http_401`、`http_403`、`network_error`、`invalid_response` 等结果均需排查。任一在线目录获取失败时退出码为 1。加上 `--require-listed` 后，存在未列出的路由也会返回 1。参数或配置格式不合法返回 2。
- 工具只访问固定的官方 HTTPS 主机。拒绝重定向，不输出原始错误正文、请求头或密钥。默认每页网络超时 10 秒，最多 50 页，每页最多 4 MiB。目录可能包含专属模型标识，报告应限制在内部使用。离线测试命令为 `python -B -m unittest -v ops.test_discover_models`。

## 二、按获批范围上线

1. 保留现有环境的完整配置快照，将已批准的路由和模型条目合入候选快照。删除未采购或未验收的候选路由。启用一个账号时，该账号下所有路由都必须填写采购价、销售价和上游 ID。生产模板默认禁用全部渠道、没有项目授权，直接同步到已有环境会停用当前渠道。
2. 按[账号手册](accounts.md)填写合同、授权地区、有效期、转售许可和项目列表。模板中的 8192 上下文与 2048 最大输出是网关的保守限制，可按实际模型、合同和压测结果调整。按真实的共享配额设置[模型组和限流规则](rate-limiting.md)。
3. 价格字段以每百万 Token 的人民币微元计。若采购以美元计价，应使用财务确认的汇率、折扣和定价时点。DeepSeek 的公开价格分缓存命中与否、峰谷时段，当前网关按固定输入和输出两档估算，核对实际利润还需供应商账单。`null` 表示未知价格，禁止用零冒充未知成本。
4. 按[部署手册](deployment.md)在测试环境先同步目录并重启 API 实例。用已授权项目请求 `GET /v1/models`，核对仅返回该项目、该地区可用的公开别名。模型列表可见仍需分别执行小额的普通与流式生成测试，核对请求编号、用量、结算、采购成本与响应时间。用户侧仅持有 chy 项目密钥，上游密钥始终留在服务端。
