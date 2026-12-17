# TracePilot 第一阶段实战 · 从一次 504 学会 Function Calling

> Go 网关从 14:05 开始返回 504，值班同学手里没有请求号。助手怎么找到第一条可用线索？它什么时候应该承认证据不足？

学完本课，你应该能在空白文件里写出一个最小循环，让模型提出查询、让 Go 决定能否执行、让查询结果进入下一轮对话。最后，你要能用测试证明程序会拒绝拼错的证据。

## 先跑一次，再看源码

双击 [lesson.html](lesson.html)，选 **02 逐步查证**。第一次看时先预测下一轮要传什么，再展开 JSON 核对。整个页面可以离线打开。

在含 `go.mod` 的目录打开 PowerShell。Windows x64 用户可以直接运行 `.\phase1-lab.exe -case serial`。要改代码，请用 Go 1.24 或更高版本。练习仅用标准库，无需数据库、容器或密钥。

```powershell
go run ./cmd/phase1 -case serial
go run ./cmd/phase1 -case serial -json
go test -run '^TestLessons$/^serial$' -count=1 -v ./phase1
```

第一条命令显示调用顺序，第二条打印每轮输入、归一化的模型回复和工具回填，第三条逐轮检查消息历史。想留一份方便搜索的文件，可用 `go run ./cmd/phase1 -case serial -json | Out-File -Encoding utf8 serial.json`。

默认的 [Replay](phase1/demo.go) 用预写脚本模拟模型回复。日志检索、链路查询、参数检查、消息回填和证据校验都由 Go 执行。数据是虚构的，改 Prompt 不会改变脚本的选择。真实模型接入见文末。

## 第一遍只追踪一个值

在 `serial` 案例中搜索 `gw81`。先找出它第一次出现在哪里，再找出谁把它写入下一次工具请求。

| 模型轮次 | 发送给模型的消息 | 本轮决定与 Go 执行结果 |
| --- | --- | --- |
| 1 | 2 条，`system` 和 `user` | 模型提出 `search_logs`。Go 从服务日志中找到 L1，内容包括 `upstream_timeout`、504 和请求号 `gw81`。 |
| 2 | 4 条，追加上一轮的 `assistant` 和 `tool` | 模型从回填中读到 `gw81`，提出 `get_trace`。Go 返回 T1 和 T2。 |
| 3 | 6 条，再追加一对 `assistant` 和 `tool` | 模型交付报告。Go 核实 L1 和 T2 都属于 `gw81`，且分别记录了超时事件和失败跨度。 |

T1 的 `router.select` 只用 3 ms 且成功。T2 的 `atlas.chat` 用了 8001 ms，直到超时也没有收到首字节。可以优先检查下游等待阶段。要区分上游实际变慢和网关给下游的时间过短，还需要同一时间窗的首字节延迟分布与剩余超时预算。

### 把三种 ID 分清

| 字段 | 这次的值 | 用途 |
| --- | --- | --- |
| `tool_calls[].id` 与 `tool_call_id` | `call_trace_01` | 关联一次工具调用和它的返回值。一个函数可以在同轮被调用多次。 |
| `trace_id` | `gw81` | 把同一个业务请求的日志和链路串起来。 |
| `refs` 里的证据编号 | `L1`、`T2` | 指向本次运行实际查到的原始记录，方便人复核。 |

第二轮模型返回的 `assistant.tool_calls[0]` 如下。

```json
{
  "id": "call_trace_01",
  "type": "function",
  "function": {
    "name": "get_trace",
    "arguments": "{\"trace_id\":\"gw81\",\"view\":\"critical_path\"}"
  }
}
```

`arguments` 在这个协议里是字符串。第一次解码 HTTP 响应得到字符串，第二次在 `getTrace` 里按业务字段解出参数。Go 核对请求号是否在本任务的允许集合中，再查数据。回填时保留模型发来的整条助手消息，并为每个调用追加一条 `role=tool` 消息。其 `tool_call_id` 必须等于对应调用的 `id`，`content` 是工具结果编码后的字符串。

完整项目里的旧版 `planner.go` 让模型在普通文本里写 `{"tool":"logs"}` 这样的动作。这里使用 Chat Completions 的 `tools`、`tool_calls` 和 `tool_call_id` 字段。两套入口独立，第一阶段压缩包只包含本课内容。

## 带着断点读代码

从 [run.go 的 Run](phase1/run.go) 开始。用 IDE 调试 [TestLessons/serial](phase1/run_test.go)，按下表观察变量。行号对应随包源码。

| 断点 | 看什么 | 你要能回答的问题 |
| --- | --- | --- |
| `run.go:44`，调用 `model.Complete` | `req.Messages`、`req.Tools`、`allowed` | 为什么第一轮有工具说明，却没有日志或请求号？ |
| [demo.go:46](phase1/demo.go)，`Replay.Complete` | `foundID` 的来源 | 如果 L1 换了请求号，第二次工具请求会跟着变吗？ |
| `run.go:81` → [tools.go:18](phase1/tools.go) | `call.Function.Arguments`、`allowed`、`result` | 请求号格式正确时，为什么还可能收到 `FORBIDDEN`？ |
| `run.go:87`，构造回填 | `call.ID`、`back`、`messages` | 当模型一次提出两个调用，下一轮会多几条消息？ |
| `run.go:60` → [report.go:42](phase1/report.go) | `observed`、`r.Refs`、`hasFailure` | T1 也属于 gw81，为什么不能用 L1 和 T1 支撑超时假设？ |
| [client.go:47](phase1/client.go)，`Client.Complete` | `payload`、`choices`、`finish_reason`、`usage` | 在 `TestHTTPRoundTrip` 中看协议如何经过本机 HTTP 服务。离线脚本直接运行时不会经过这里。 |

再读三份短文件。[prompt.txt](phase1/prompt.txt) 写明排障目标、取证顺序和何时保留判断。[tools.json](phase1/tools.json) 向模型声明函数签名和参数约束。[types.go](phase1/types.go) 定义了 Go 与模型交换的信息。修改工具签名时，记得同步业务校验、测试以及 [设计协议](design/contracts/tools.json) 中对应的两个工具。

## 三次动手练习

### 练习一 · 算出下一轮的消息数量

```powershell
go run ./cmd/phase1 -case parallel
go run ./cmd/phase1 -case serial
go test -count=1 -v -run '^TestLessons$' ./phase1
```

`parallel` 已给出 gw81，同一条助手消息中有两个工具调用。Go 依次读取两份内存快照，回填两条结果，所以第二轮有 2 + 1 + 2 = 5 条消息。`serial` 必须等第一轮给出请求号，输入消息数是 2 → 4 → 6。比较时把模型请求次数和工具调用次数分开计算。

**改一次代码。** 暂时把 `run.go` 构造回填的 `ToolCallID: call.ID` 改为 `ToolCallID: call.Function.Name`。重跑 `TestLessons`，预期看到“回填 ID 错误”。恢复改动，确认测试转绿。这也解释了为什么仅仅看最终答案不够。

### 练习二 · 让模型犯一次可以修正的错

```powershell
go run ./cmd/phase1 -case badargs -json
go test -count=1 -v -run 'TestToolArgumentsAreValidatedByGo|TestGrantOnlyOnNextRound|TestBoundsAndCancel' ./phase1
```

第一轮 `limit=99` 超过上限 20，Go 返回 `INVALID_ARGUMENTS`。第二轮脚本改成 5 并同时申请查链路，第三轮交报告。输入消息数是 2 → 4 → 7。观察第二轮的 `request.messages`，找出模型从哪里得知上一次失败。这个案例只支持离线模式。

**自己补一条测试。** 在 [tools_test.go](phase1/tools_test.go) 里找到已有的 `limit=21` 反例，再给同一个 `search_logs` 请求传 20。20 应成功，21 应得到 `INVALID_ARGUMENTS`。修改提示词后，Go 仍应执行相同的边界检查。

### 练习三 · 质疑一份看起来合理的报告

```powershell
go run ./cmd/phase1 -case mismatch
go test -count=1 -v -run 'TestReportNeedsCorroboration|TestHTTPRoundTrip' ./phase1
```

`mismatch` 的失败跨度属于另一个请求。查 gw81 时不会返回它，最终状态为 `insufficient`。再看 `TestReportNeedsCorroboration`，其中直接构造了引用错误、重复、未读和跨请求的报告，用于独立检验最后一道检查。

**自己做一次反例。** 在 [demo.go](phase1/demo.go) 的 `base.Traces` 中只把 T2 的 `status=DEADLINE_EXCEEDED` 改为 `status=OK`。运行 `serial`。脚本仍会根据 T2 编号提出假设，但 Go 会报“报告不合格”。恢复改动后运行全部测试。这项检查只覆盖约定的 504 证据条件，无法证明任意自然语言结论都正确。

## 可选 · 接一次真实模型

先执行 `go test -count=1 -v -run '^TestHTTPRoundTrip$' ./phase1`。它用 `httptest` 在本地跑完三轮 HTTP 请求，检查鉴权头、首轮数据隔离和用量解析，不会调用付费模型。

实测需要支持非流式 Chat Completions、`tools`、`tool_choice=auto` 和标准工具消息回填的模型。这里未实现供应商私有的推理字段回传。将示例地址与模型 ID 换成你有权使用的配置，地址须以 `/chat/completions` 结尾。远端使用 HTTPS，本机回环地址也支持 HTTP。若服务不需要密钥，可跳过读取密钥的那一行。

```powershell
$env:TRACEPILOT_ENDPOINT = 'https://example.invalid/v1/chat/completions'
$env:TRACEPILOT_MODEL = '替换为实际模型ID'
$env:TRACEPILOT_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'API Key' -AsSecureString)).Password
try {
    go run ./cmd/phase1 -case serial -live -json
} finally {
    Remove-Item Env:TRACEPILOT_KEY -ErrorAction SilentlyContinue
}
```

只有加了 `-live` 才会把问题、Prompt、工具定义和查到的模拟数据发给配置的模型。最多 5 次模型请求、6 次工具调用，单轮最多 2 次工具调用。单次 HTTP 请求限时 20 秒，整次排障限时 60 秒。失败请求也可能计费。不要把生产日志、用户隐私或凭据放进练习数据。

实测时先看模型有没有按证据选择工具，再看最终引用是否有效，最后统计轮次和 `usage.total_tokens`。供应商缺失用量时记为未知。真实模型可能提前停止、改变查询顺序或输出不合格报告，程序会呈现实际结果或报错，不会自动换回脚本。

## 修改后验证

```powershell
go test -count=1 -cover ./...
go vet ./...
go run ./cmd/phase1 -html my-lesson.html
```

`go:embed` 会在编译时读取提示词、工具定义和页面模板。改完请用 `go run` 或重新编译，随包的可执行文件与静态页面不会自动更新。导出时请使用新的 HTML 文件名，程序会拒绝覆盖已有文件。也可以运行 `go run ./cmd/phase1 -serve` 在本机 8931 端口查看回放，按 Ctrl+C 停止。如果端口已有预览，直接打开 [本机页面](http://127.0.0.1:8931/) 即可。

**阶段验收**　合上源码，画出 `serial` 的六条输入消息，标出两对工具调用 ID，再说清楚为什么没有查到失败跨度时应该返回 `insufficient`。面试时可以展示这组测试和一次实际运行记录。离线脚本可验证程序行为，模型选对工具的比例和真实排障耗时需要另外实测。
