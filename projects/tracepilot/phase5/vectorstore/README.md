# 第五阶段 · 可持久化的排障手册

本课验证三个问题。进程重启后能否继续查到同版手册？手册换版后旧引用是否仍会被接受？MCP 子进程能否在没有数据库密码的情况下返回相同结果？

## 在本机练习库试一次

先启动团队版以创建 `tracepilot_team` 核心表和演示授权。在含 `go.mod` 的项目目录中打开 PowerShell。命令默认使用团队启动脚本生成的本机连接配置，连接地址是 `127.0.0.1:55484`。这套本地维护命令按练习管理员身份工作，不能开放给不受信任的终端用户。团队 API 还需负责角色权限、变更审批和审计。

```powershell
go run ./cmd/knowledge -mode list
go run ./cmd/knowledge -mode seed
go run ./cmd/knowledge -mode search -q '网关 504 首字节超时 upstream_timeout' -k 2
go run ./cmd/knowledge -mode mcp-search -q '网关 504 首字节超时 upstream_timeout' -k 2
```

最后两次运行会各自启动新进程。在未加入其他文档时，首位应为 `gw-first-byte@v2#0`。比较 `keyword_rank`、`vector_rank`、`score` 和 `text`。MCP 通过真实 stdio 子进程工作，`mode` 会不同。`backend` 为 `pgvector` 时运行 SQL 余弦查询。没有可用扩展时为 `postgres-array`，从 PostgreSQL 读取归一化数组，在 Go 进程里精确计算余弦。

### 导入、换版与失效

以下用 [sample.md](sample.md) 创建独立来源。每次练习使用新来源名，以免与前一轮版本冲突。命令提交的 Markdown 必须已通过审核和脱敏。

```powershell
$source = 'budget-' + [guid]::NewGuid().ToString('N')
go run ./cmd/knowledge -mode import -source $source -file ./phase5/vectorstore/sample.md -title '超时预算手册' -version 1
go run ./cmd/knowledge -mode import -source $source -file ./phase5/vectorstore/sample.md -title '超时预算手册（修订）' -version 2
go run ./cmd/knowledge -mode rebuild
go run ./cmd/knowledge -mode list
go run ./cmd/knowledge -mode expire -source $source
go run ./cmd/knowledge -mode list
```

同一来源只能发布更高的版本号。添加 `-expires '2030-01-01T00:00:00+08:00'` 可指定到期边界。从该时刻起文档自动退出检索。`expire` 会立即归档，原记录仍保留，旧版不会重新出现。`list` 只返回当前有效版本。再次运行 `seed` 仅补充从未出现过的演示来源。

## 断点与验证

| 入口 | 跟踪内容 |
|---|---|
| [store.go](store.go) 的 `Import` | 先验证授权与版本，再到事务外完成分块、向量化。进入短事务时再次验证权限、版本与过期状态，归档旧版，并写入新文档、章节和向量。任一步失败都会回滚。 |
| [005_vectors.sql](005_vectors.sql) | 每条向量持久化为 `real[ ]`，约束维度为 1024。服务器具备 pgvector 且有安装权限时，新建 `public.vector(1024)` 生成列。既有数组会自动转换。 |
| [search.go](search.go) 的 `Search` | 工作区、服务和成员来自可信上下文。数据库时钟决定有效期。筛选后才做 SQL 余弦或 Go 点积，再调用 [第三阶段排序器](../../phase3/knowledge/persistent.go) 做 BM25 和 RRF。 |
| [mcp.go](mcp.go) 的 `SearchMCP` | 父进程先按权限计算候选，通过一次性回环票据交给 MCP 子进程。子进程仅可领取绑定同一组工具参数的结果，不能重新选择成员、服务和查询正文。父进程逐项核对回填。 |
| `CheckHits` | 报告交付前再次核验工作区、成员、有效版本、章节与文本。K 类知识提供核查建议，故障判断仍需现场材料。 |
| `Rebuild` | 在事务外准备当前所有有效文档的向量。提交前逐份确认来源与版本，确保不会把并发发布的内容覆盖回旧版。 |

默认使用 `local-fnv1a-1024-v1` 离线特征哈希，适合演示，无法理解同义词。选择受控模型时，需要支持批量 `/embeddings` 和 1024 维浮点向量。通过环境变量 `TRACEPILOT_EMBED_ENDPOINT`、`TRACEPILOT_EMBED_MODEL` 和可选的 `TRACEPILOT_EMBED_KEY` 配置，给导入、重建和检索命令显式传 `-remote-embed`。换模型时先运行同一模型配置的重建，再让所有服务切换。重建将向配置的服务发送本作用域内所有有效手册，可能产生费用。不要将凭据写入文档和命令历史。

检索面向小型知识库，采用全量精确扫描。若扩展支持 HNSW，会为 1024 维列建立余弦索引，供向量 Top-K 实验使用。混合检索为保证可复现，仍对授权集合逐条算分，没有借助近似索引截断候选。应用按模型名区分索引，升级同名模型时应显式使用新版本名。当前重建以服务范围切换，需留意内存和向量接口配额。手册导入与失效都应由可信管理员发起。

## 运行集成测试

测试只接受两个本机练习端点。按下列方式选团队练习库，测试程序会创建随机隔离库，在其中完成建表、发布、查询、失效、授权与撤权测试。清理前同时核对库名和数据库 OID。练习角色需有 `CREATEDB` 权限。未显式提供连接时会跳过数据库测试。

```powershell
$env:TRACEPILOT_VECTOR_TEST_DB = 'postgres://tracepilot:' + (Get-Content -Raw runtime/team-password.txt).Trim() + '@127.0.0.1:55484/tracepilot_team?sslmode=disable'
try {
    go test -count=1 -v ./phase5/vectorstore ./cmd/knowledge
} finally {
    Remove-Item Env:TRACEPILOT_VECTOR_TEST_DB -ErrorAction SilentlyContinue
}
```

[集成测试](store_test.go) 会打印是否真的安装了 `public.vector`，并对照 SQL 余弦与数组路径。想核验不安装扩展的独立 PostgreSQL 16，可使用第二阶段的 `runtime/phase23-password.txt` 以及 `127.0.0.1:55483/tracepilot_lab`，其他选项相同。
