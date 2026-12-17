# 第三阶段 · 可解释的混合检索

在包含 `go.mod` 的项目根目录运行下面的练习。数据来自 [documents.json](documents.json)，里面都是虚构案例。无需模型或数据库。

```powershell
go test -count=1 -v -run '^TestHybridRetrieval$' ./phase3/knowledge
go test -count=1 -v -run 'TestScopeAndExpiry|TestPublishConcurrent|TestHTTPEmbedding' ./phase3/knowledge
```

第一条命令打印每个片段的来源、版本、序号、两路名次和融合分。`gw-first-byte@v2#0` 的关键词名次和向量名次都是 1，因此 RRF 为 `1/61 + 1/61 ≈ 0.03279`。该分数只用于本次排序。命中 `pool-history` 仅表明以前出现过连接池故障。判断这次 504 仍需现场日志和调用链。

## 沿一条问题读源码

1. [index.go](index.go) 的 `New` 选择同一工作区、服务和来源下的最高已发布版本。草稿、归档、已过期手册不参与建库。`sections` 按 Markdown 标题分段，长段每 400 个 Unicode 字符切一块，重叠 60 字。字符数是练习参数，实际 Token 数由模型分词器决定。
2. [embedding.go](embedding.go) 的 `HashEmbedder` 把中文相邻两字、英文单词和错误码映射成 1024 维带符号词频向量，归一化后计算点积。它能离线演示向量管线，无法理解同义词。为了过滤哈希碰撞，本地模式要求至少一个词匹配。
3. [search.go](search.go) 的 `Search` 先按工作区、服务、有效期、主题及文档类型筛选，再在候选集上计算 BM25 和余弦相似度。两路用各自的名次做 RRF 融合，最多返回 5 个片段。每条结果保留文档来源、版本、段落序号和模型版本。
4. [index_test.go](index_test.go) 验证旧版本、跨租户、到期边界和并发发布。[embedding_test.go](embedding_test.go) 用本机模拟服务演示批量向量乱序、纯语义命中、接口错误、模型维度漂移与发布失败回退。没有测量实际神经网络模型的召回率。

## 替换手册和向量模型

调用方负责身份验证与服务授权。`Query.Workspace` 和 `Query.Service` 来自任务，`At` 默认取当前时间。不要让模型直接提供这三个参数。下面片段可放在返回 `error` 的 Go 函数内，`ctx` 为已有上下文，`r` 为审核清单的 `io.Reader`。

```go
docs, err := knowledge.ReadDocuments(r)
if err != nil { return err }
idx, err := knowledge.New(ctx, docs, nil)
if err != nil { return err }
hits, err := idx.Search(ctx, knowledge.Query{
    Workspace: "demo", Service: "gateway",
    Text: "网关 504 首字节超时 upstream_timeout", Topic: "latency",
    DocumentType: "runbook", TopK: 2,
})
if err != nil { return err }
for _, h := range hits {
    fmt.Printf("%s@v%d#%d (%.5f) %s\n", h.Source, h.Version, h.Ordinal, h.Score, h.Heading)
}
return nil
```

清单采用 UTF-8 JSON 数组，字段见 [示例](documents.json)。每个工作区与服务内的 `source` 是稳定标识。发布更新时递增 `version`、将 `status` 设为 `published`，可设置 RFC 3339 格式的 `expires_at`。应用运行期间调用 `idx.Publish(ctx, doc)`，先建好新分块与向量，再一次切换版本。内存索引重启会丢失，需同时更新可信清单。

若已有获准使用的向量服务，调用 `knowledge.NewHTTPEmbedder(endpoint, model, key)`，检查错误后将返回对象传给 `knowledge.New` 的第三个参数。地址必须以 `/embeddings` 结尾，远端使用 HTTPS。本机回环地址支持 HTTP。建库时会将清单中每个有效已发布版本的标题、章节和正文发送给该服务，检索时会发送查询文字。请先按数据授权筛选清单并脱敏，避免发送无关租户内容。换模型后整库重建。当前采用小型内存索引和精确扫描，未启用 pgvector。

**动手练习**　只保留 `TestHybridRetrieval` 的查询词 `TTFB`，观察离线结果。再运行 `TestHTTPEmbedding`，看模拟向量服务如何把相同查询映射到首字节片段。这个实验说明了向量通道可以补充关键词未命中的候选，实际收益需要在独立题集上评测。
