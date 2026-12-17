# 第三阶段 · 给排障助手接入手册、会话记忆和 MCP

**先做一个预测。** 如果上周的故障复盘写着“连接池耗尽”，而今天的下游跨度显示等待首字节 8001 ms，哪一条可以用来描述本次故障？把今天的日志、链路都去掉，报告又该怎么写？

## 用同一问题做三次对照

在 [排障实验室](http://127.0.0.1:8932/) 保持同一个会话、案例和问题，依次选择“不检索”“本地 RAG”“MCP”，各提交一次。打开“模式对照”，点报告中的 K1 可以定位手册。工作台启动方法见 [第二阶段](PHASE2.md)。

也能直接在压缩包根目录用 PowerShell 跑，命令行比较不会读取上一单的摘要，无需数据库。Windows x64 可把 `go run ./cmd/lab` 换成 `.\tracepilot-lab.exe`。

```powershell
go run ./cmd/lab -mode compare -case serial
go run ./cmd/lab -mode compare -case conflict
go run ./cmd/lab -mode compare -case empty
go run ./cmd/lab -mode compare -case injection -rag direct -json
```

| 路径 | 网关 504 正常案例的预期 | 最值得观察的地方 |
|---|---|---|
| `off` | 3 次模型决策、2 次工具、引用 L1 和 T2 | 现场线索是否足够定位等待环节。 |
| `direct` | 4 次模型决策、3 次工具、增加 K1 | `search_knowledge` 的两个命中都带版本和排名。报告只引用用到的片段。 |
| `mcp` | 与 direct 的证据、命中和建议一致 | 同一个工具改由独立进程提供。可以在协议边界设置超时、检查参数与验证响应。 |

这里的数字来自固定脚本，只能验证流程。`Replay` 根据案例和回填选择动作，模型自主决策以及检索能否提高真实排障质量需要单独实测。

## 沿着 K1 读一遍代码

1. **导入与分块**　[documents.json](phase3/knowledge/documents.json) 包含虚构的已审核手册、归档版本、过期手册、其他服务文档和一份错误方向的历史复盘。[index.go](phase3/knowledge/index.go) 对每个服务及来源先选最高已发布版本，再检查有效期。过期后不自动回到旧版。按标题分段，长段每 400 个 Unicode 字符切开，重叠 60 个字符。
2. **Embedding**　[embedding.go](phase3/knowledge/embedding.go) 默认将中文相邻两字、英文词和错误码映射为 1024 维带符号特征哈希向量。归一化后点积就是余弦相似度。这个离线算法无法理解同义词，真实语义模型通过 `HTTPEmbedder` 接入。当前小库在内存做精确检索，重启从清单重建，没有启用 pgvector。
3. **混合检索**　[search.go](phase3/knowledge/search.go) 先过滤工作区、服务、有效期、主题和类型，再各自计算 BM25、向量名次，用 RRF 融合。两路第一的片段得分为 `1/61 + 1/61 ≈ 0.03279`。这是排序分数，不能解释为故障概率。查看 [检索模块练习](phase3/knowledge/README.md)。
4. **把工具接回模型**　[rag.go](phase3/rag.go) 的 `Query` 仅从当前证据提取固定信号。`Lookup` 选择进程内或 MCP，给命中分配本次任务的 K 编号。完整排名留在步骤结果，模型只接收引用、出处和文本。展开第 6 步，对照 `items[0]` 和 `hits[0]`，K1 应能追到 `gw-first-byte@v2#0`。
5. **管好上下文**　[context.go](phase3/context.go) 的 `Pack` 按序列化 JSON 的字节数检查 8192 字节预算。日志太长时保留时间、请求号、状态、耗时与证据编号。再放不下会舍弃旧摘要，仍超限则显式失败。这里按字节近似控制，模型实际 Token 以服务端用量为准。对照“日志注入”的原始 L1 与下一次模型请求的 `before_bytes / after_bytes`。
6. **核实结论**　`Verify` 先拒绝格式错误和伪造引用，再把历史知识移开，只用当前日志与失败跨度验证超时假设。检查范围仅覆盖本课 504 规则，无法保证任意自然语言答案正确。

## 四个值得调试的边界

| 在工作台做什么 | 该看到什么 | 断点与测试 |
|---|---|---|
| 先跑网关 504，再在同会话跑“缺少现场证据” | 会话摘要存在，但新任务只读到 K1，结果为“证据不足”。再新建会话，摘要应为空。 | [store.go](phase2/store.go) 的 `Submit` 冻结摘要，[worker.go](phase2/worker.go) 的 `finish` 在成功事务里更新摘要。 |
| 选“历史冲突” | 数据库连接池复盘只提示补查，当前证据仍指向首字节超时。 | [replay.go](phase2/replay.go) 与 [测试](phase2/plan_test.go) 中的 `TestPlanRAGAndFieldEvidence`。 |
| 选“日志注入” | 日志含有虚构的重启指令和 T99。程序只暴露受限读取工具，报告拒绝未读引用。 | `TestPlanInjectionClippingAndMemory`、`TestPackKeepsEvidenceAndCalls`。不代表对所有提示注入免疫。 |
| 同题切换本地 RAG 与 MCP | 两个进程使用同一工具声明、相同查询和同一份内置手册。 | [MCP 指南](phase3/mcp/README.md) 与 `TestLookupDirectAndMCPAgree`。 |

MCP 实现为本机 stdio 子集。宿主启动同一个程序的 `-mode mcp` 子进程，依次握手、发现工具、调用、关闭。父进程不会传入数据库连接和模型密钥。`tool_call_id` 属于模型对话，JSON-RPC 的 `id` 属于进程通信，K1 属于本次报告，三者不能混用。

## 动手练习

```powershell
go test -count=1 -v -run 'TestHybridRetrieval|TestScopeAndExpiry|TestHTTPEmbedding' ./phase3/knowledge
go test -count=1 -v -run 'TestLookupDirectAndMCPAgree|TestPack|TestKnowledgeCannotProveIncident' ./phase3
go test -count=1 -v -run 'TestMCPSubprocess|TestServerProtocol' ./phase3/mcp
go test -count=1 -run '^TestModelAndRetrieval$' ./cmd/lab
```

**自己发布一个新版本。** 复制 [手册清单](phase3/knowledge/documents.json) 为项目根目录下的 `my-docs.json`。给 `gw-first-byte` 增加一个已发布的第 3 版，改一下标题和操作建议。运行以下命令，检查 direct 与 MCP 显示的来源版本。再把第 3 版的 `expires_at` 设为 `2020-01-01T00:00:00Z`，确认第 2 版不会自动复活。使用自定义文件时请在一轮对照期间保持文件不变，MCP 每次会重新读取它。

```powershell
go run ./cmd/lab -mode compare -case serial -docs .\my-docs.json
```

**可选的真实模型实验。** 先按 [第一阶段的调用设置](PHASE1.md) 在当前进程中配置 `TRACEPILOT_ENDPOINT`、`TRACEPILOT_MODEL` 和可选密钥 `TRACEPILOT_KEY`，在清除密钥前执行下列第一条。第二条需要另外配置 `TRACEPILOT_EMBED_ENDPOINT`、`TRACEPILOT_EMBED_MODEL` 与可选的 `TRACEPILOT_EMBED_KEY`。向量接口须以 `/embeddings` 结尾。两个开关可在 direct 路径同时启用。

```powershell
go run ./cmd/lab -mode compare -case serial -rag direct -live -json
go run ./cmd/lab -mode compare -case serial -rag direct -remote-embed -json
```

`-live` 将问题和实际命中的工具内容发给配置的模型，最多 5 次模型请求。`-remote-embed` 将本服务可用手册和检索词发给向量接口，建库也会发生调用。两者均可能收费，仅使用获准的脱敏内容。默认运行不联网。工作台和持久化 Worker 固定用教学脚本，外部接口只在显式选择的命令行实验中启用。本机集成测试已验证协议和上下文传递，尚未调用真实供应商。

**阶段验收**　能解释从日志到 K1 的数据流，能解释高检索分为何无法证明本次根因，能展示一次旧版文档失效和一次配对完整的上下文裁剪。之后再用独立故障题集衡量真实召回与建议质量。
