# 用 MCP 把检索放到独立进程

本包实现 MCP `2025-06-18` 的本机 stdio 子集，仅提供 `search_knowledge`。宿主选定可执行文件、工作区、服务、查询词和文档库。模型可以填写的参数只有 `topic`、`document_type`、`top_k`。知识查询函数由宿主注入，便于与进程内直接调用做同题对照。

## 跟踪一次调用

在含 `go.mod` 的目录执行以下命令。测试会启动同一个测试二进制的副本，经真实的标准输入和输出管道收发消息，无需外部模型或 MCP 服务。

```powershell
go test -count=1 -v -run 'TestMCPSubprocess|TestServerProtocol|TestToolDefinitionMatchesDesign' ./phase3/mcp
```

阅读 [client.go](client.go) 的 `exchange` 和 [server.go](server.go) 的 `dispatch`，给测试设置断点。每行传输一条 UTF-8 JSON-RPC 2.0 消息。

| 方向 | 方法 | 应看到的结果 |
| --- | --- | --- |
| 父进程 → 子进程 | `initialize`，编号 1 | 返回协议版本、服务器信息和工具能力 |
| 父进程 → 子进程 | `notifications/initialized` | 通知没有编号，服务端无需回复 |
| 父进程 → 子进程 | `tools/list`，编号 2 | 只有一份[只读工具定义](tool.json)，客户端核对名称、描述和输入约束 |
| 父进程 → 子进程 | `tools/call`，编号 3 | 校验三个参数，调用宿主提供的 `Handler`，用 `content[0].text` 回填 JSON 文本 |
| 父进程 → 子进程 | 关闭标准输入 | 服务端读到 EOF 退出，客户端回收子进程 |

一条有效的调用请求如下。

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search_knowledge","arguments":{"topic":"latency","document_type":"all","top_k":2}}}
```

`id=3` 关联这次进程通信。第一阶段模型回复里的 `tool_call_id` 由 Agent 另行维护。检索结果中的 K 编号还要交给报告校验器核对来源。

## 边界与练习

- `Call` 启动宿主指定的可信绝对路径。固定参数可以携带非敏感的语料路径。`CallWithQuery` 通过专用变量 `TRACEPILOT_MCP_QUERY` 提供最多 8192 字节的已筛选检索词。只保留系统和临时目录变量，不继承数据库、模型或代理配置。进程环境对有权限的本机用户仍可见，请勿写入秘密。
- 从创建子进程到回收最多 10 秒，调用方更短的截止时间优先。工具参数上限 4 KiB，原始结果上限 96 KiB，单行上限 256 KiB。服务端处理器需配合 `context` 取消。外层关闭输入流可以结束等待下一条消息的读取。
- 在 [mcp_test.go](mcp_test.go) 增加一个 `top_k=6` 或额外携带 `service` 字段的请求。预期收到 `-32602`，检索函数调用次数保持不变。再让处理器返回错误，预期 `isError=true`，异常原文不会回传。
- 教学客户端为每次查询建立独立连接，固定协商版本和唯一工具，适合观察工具发现与进程边界。尚未实现长连接复用、并发请求分派、远程 HTTP 或完整通用客户端能力。独立进程仍以本机用户身份运行，工具实现与可执行文件必须可信。
