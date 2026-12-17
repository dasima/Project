# 客户端接入指南

若要先通过界面试用模型、调试 SSE 或查看账单，请打开[本地开发者控制台](console.md)。[模型目录](model-catalog.md)列出预置的 GPT、Claude、DeepSeek、通义千问、MiniMax 与 Grok 模型 ID。下文仍使用兼容别名演示 HTTP 接入。

先用 `GET /v1/models` 确认项目能使用哪些模型，再选择协议。这里的模型名是网关公开的别名，真实的供应商模型和账号由运营方配置。新项目需完成模型授权和入账，具体接口见 [OpenAPI 3.1](../spec/openapi.json)。

| 目标 | 入口 | 示例别名 | 客户端协议 |
|---|---|---|---|
| OpenAI 模型 | `POST /v1/chat/completions` | `chy-gpt` | Chat Completions 文本子集 |
| DeepSeek 模型 | `POST /v1/chat/completions` | `chy-deepseek` | 同上 |
| 通义千问 | `POST /v1/chat/completions` | `qwen3.7-plus` | 纯文本 JSON 或 SSE |
| MiniMax | `POST /v1/chat/completions` | `minimax-m4` | 上游 ID 的大小写由路由配置控制 |
| Grok | `POST /v1/chat/completions` | `grok-4.6` | 由 xAI 渠道提供 |
| Claude 文本对话 | `POST /v1/chat/completions` | `chy-claude` | 开头的 system 文本会转换为原生 system |
| Claude Code 与客户端工具 | `POST /v1/messages` | `chy-claude` | Anthropic Messages 子集，支持 JSON 与 SSE |
| 估算上下文 | `POST /v1/messages/count_tokens` | `chy-claude` | 返回 `input_tokens`，不产生回复或余额扣款 |
| 离线联调 | 以上三种 POST 入口 | `chy-mock` | 本地固定回复 `OK`，输入和输出各计 1 Token，计数返回 1 |

真实渠道只可用于供应商授权的地区、用途与终端用户。接入 OpenAI 需要相应的 API 授权。Claude Code 是使用 Anthropic 接口的客户端。请将供应商 API 凭证保存在服务端，给每个应用发放独立的 chy 项目密钥，避免使用个人登录会话或订阅凭据。

## 1. 确认模型与余额

下面的示例在 Bash 或 Git Bash 中运行，依赖 curl 与 Python 3。将 `CHY_BASE_URL` 设为实际网关根地址，例如受信开发机上的 `http://127.0.0.1:8080` 或正式 HTTPS 域名。使用密钥管理工具注入 `CHY_PROJECT_KEY`。示例不会打印密钥。调试时请勿开启 shell 命令跟踪或 curl 的详细请求日志。

```bash
: "${CHY_BASE_URL:?请设置网关根地址}"
: "${CHY_PROJECT_KEY:?请设置项目密钥}"
base="${CHY_BASE_URL%/}"
chy_get() {
  curl --silent --show-error --fail-with-body \
    -H "Authorization: Bearer $CHY_PROJECT_KEY" "$base$1"
}
chy_get /v1/models
chy_get /v1/balance
```

计价单位为人民币微元，1 元等于 1,000,000 微元。项目价格按每百万 Token 报价。以模型列表中的上下文窗口、最大输出和价格为准。模型未列出时先核对项目授权、渠道状态和地区许可。

## 2. 文本调用与幂等

把 `chat_model` 改为项目已有的别名。保持同一业务请求的幂等键，新的用户操作生成新的键。下面的 Python 命令在 Windows 也可使用 `python` 代替 `python3`。

```bash
chat_model=chy-mock
chat_key="$(python3 -c 'from uuid import uuid4; print(uuid4())')"
curl --silent --show-error --fail-with-body -i \
  -H "Authorization: Bearer $CHY_PROJECT_KEY" \
  -H "Idempotency-Key: $chat_key" \
  -H 'Content-Type: application/json' \
  --data-binary @- "$base/v1/chat/completions" <<JSON
{"model":"$chat_model","messages":[{"role":"user","content":"用一句话介绍流水线。"}],"max_tokens":128,"stream":false}
JSON
```

- Chat 必须携带 `Idempotency-Key`，值为 8 至 128 位，只能包含字母、数字、点、下划线、冒号和连字符。请求只接受 `model`、`messages`、`max_tokens`、`stream`、`n`，其中 `n` 只能为 1。不要传入 SDK 额外生成的采样参数、工具列表或 `stream_options`。
- 切换至 SSE 时使用新的键，改为 `"stream":true` 并给 curl 添加 `-N`。成功流会依次返回内容帧、结束选择、空 `choices` 的用量帧与 `[DONE]`。若出现 `event: error` 或缺少结束标记，请保存 `X-Request-Id` 排查。
- 已受理的请求再次提交同一个键会返回 409。原请求编号见 Chat 错误体的 `error.request_id`。可执行 `chy_get "/v1/requests/$request_id"` 查询，其中 `request_id` 是该编号。状态接口不会重放生成正文。

## 3. Anthropic 原生调用

原生入口只路由到 Anthropic 或开发环境的 mock。用 `x-api-key` 或 `Authorization: Bearer` 发送同一类项目密钥即可。两个值冲突时网关拒绝请求。上游协议版本固定为 `2023-06-01`，兼容使用 `?beta=true` 的客户端。`anthropic-beta` 仅声明所需特性，不能扩大已授权的模型能力。

```bash
native_model=chy-mock
chy_native() {
  curl --silent --show-error --fail-with-body -i -N \
    -H "x-api-key: $CHY_PROJECT_KEY" \
    -H 'anthropic-version: 2023-06-01' \
    -H 'Content-Type: application/json' \
    --data-binary @- "$base$1" "${@:2}"
}
chy_native /v1/messages/count_tokens <<JSON
{"model":"$native_model","messages":[{"role":"user","content":"你好"}]}
JSON
native_key="$(python3 -c 'from uuid import uuid4; print(uuid4())')"
chy_native /v1/messages -H "Idempotency-Key: $native_key" <<JSON
{"model":"$native_model","max_tokens":128,"stream":true,"messages":[{"role":"user","content":"你好"}]}
JSON
```

原生生成接口的幂等键可选。省略时每个 HTTP 调用均使用新编号，重试可能产生额外费用。需要自动重试的程序应显式管理幂等键。不要在 CLI 的全局请求头中固定同一个键。计数估算与实际结算分开，发起计数时请移除 `max_tokens` 和 `stream`。

原生 SSE 使用 `message_start`、若干组 `content_block_start/delta/stop`、`message_delta` 和 `message_stop`。中间允许 `ping`。`message_delta.usage.output_tokens` 为累计值。当前统一按输入价核算普通输入、缓存创建与缓存读取。用 `X-Request-Id` 追踪网关请求，响应中的 `msg_…` 是消息标识。

### 客户端工具

以下示例需要已授权的 `chy-claude` 路由。`chy-mock` 仅模拟文本确认，不能验证模型的工具选择行为。

```bash
tool_key="$(python3 -c 'from uuid import uuid4; print(uuid4())')"
chy_native /v1/messages -H "Idempotency-Key: $tool_key" <<'JSON'
{
  "model":"chy-claude",
  "max_tokens":256,
  "messages":[{"role":"user","content":"今天一食堂的菜单是什么？"}],
  "tools":[{
    "name":"get_menu",
    "description":"由客户端查询指定食堂的菜单。",
    "input_schema":{"type":"object","properties":{"canteen":{"type":"string"}},"required":["canteen"]}
  }]
}
JSON
```

1. 若模型返回 `stop_reason=tool_use`，取出内容块里的 `id`、`name` 和 `input`。流式调用按块索引拼接 `input_json_delta.partial_json`，收到 `content_block_stop` 才解析参数，并等待整个请求正常结束。
2. 客户端检查工具白名单、参数和当前用户权限，再执行本地业务函数。网关不会执行工具或代替用户确认操作。
3. 保留原始请求的 `tools` 和消息历史，追加模型返回的完整 assistant 内容，再追加关联的 user 工具结果。以下为追加部分，实际使用模型返回的 ID 与经核验的业务数据。下一轮属于新的生成请求，应使用新的幂等键。

```json
[
  {"role":"assistant","content":[{"type":"tool_use","id":"toolu_demo","name":"get_menu","input":{"canteen":"一食堂"}}]},
  {"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_demo","content":"番茄鸡蛋、青菜和米饭"}]}
]
```

## 4. Claude Code 配置与验收

先用第 3 节的原生测试验证网络和权限。以下命令在独立子 shell 中设置变量，结束后不改变其他终端的默认模型。`ANTHROPIC_BASE_URL` 使用网关根地址，CLI 会自行追加 `/v1/messages`。项目密钥只传给受信的测试环境。请用空白工作目录做首次试验，避免发送真实项目内容。

```bash
(
  unset ANTHROPIC_API_KEY
  export ANTHROPIC_BASE_URL="$base"
  export ANTHROPIC_AUTH_TOKEN="$CHY_PROJECT_KEY"
  export ANTHROPIC_MODEL=chy-claude
  export ANTHROPIC_DEFAULT_SONNET_MODEL=chy-claude
  export ANTHROPIC_DEFAULT_OPUS_MODEL=chy-claude
  export ANTHROPIC_DEFAULT_HAIKU_MODEL=chy-claude
  claude --model chy-claude -p '仅回复 OK，不读取文件，不调用工具。'
)
```

这里将 CLI 的多个默认模型指向同一公开别名，便于首次验收。若需不同档位，先为项目配置和授权对应别名，再分别替换。客户端版本、模型能力与 beta 特性会影响兼容性。当前适配范围是文本和客户端工具，禁止图片、文档等多模态输入及供应商托管的额外计费工具。第三方 CLI 的全部功能与真实账号可用性需按实际版本验收。

## 5. 排查失败

| 现象 | 处理 |
|---|---|
| 400 或 413 | 对照契约核对字段和请求大小，精简上下文，检查工具类型及内容块 |
| 401 或 403 | 检查项目密钥、两个鉴权头是否冲突、模型授权与服务地区 |
| 402 | 检查可用余额和本次预留金额，入账须由内网财务服务办理 |
| 409 | 使用原请求编号核对处理结果，避免重复调用 |
| 429 | 按 `Retry-After` 退避并降低并发，对已受理的生成请求先查询状态 |
| 503、504 或 SSE 中断 | 保存请求编号与时间，查询结算状态，避免直接换键重发 |

原生错误采用 `type=error`、`error.type`、`error.message` 与顶层 `request_id`。报障只需提供接口、请求编号、时间和状态码，避免上传密钥、业务正文或完整请求日志。

财务接口只供独立内网服务调用，生产同时验证受信 mTLS 客户端证书和固定 Bearer 服务令牌。证书 URI SAN 及凭据轮换见 [部署手册](deployment.md)。项目客户端和 Claude Code 都不需要财务凭据。
