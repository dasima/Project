# 云答智能客服系统

用户提出充值、会员时长、会员权益、云盘文件、播放记录或下载记录问题后，系统给出三个不同的候选问题。有歧义时请用户先选择，明确时直接展开首条答案。运营人员可以查看原问和逐条评分、接管会话、修订知识并复核低分回复。

## 从源码启动

需要 Go 1.24+、Node.js 22.18+ 和 pnpm 11。以下命令从仓库根目录运行。Go 通过 `go:embed` 嵌入网页，首次测试、编译或构建镜像前必须生成 `dist/`。

```sh
cd projects/support-hub
pnpm install --frozen-lockfile
pnpm run build
go test -count=1 ./...
go vet ./...
node miniprogram/check.cjs
```

在当前目录用 Bash 启动本机演示。首次运行自动初始化六类 24 条知识，状态保存在本机文件。演示模式允许直接进入运营后台，只适用于隔离环境和测试数据。

```sh
SUPPORT_DATABASE_URL='' SUPPORT_ADMIN_PASSWORD='' SUPPORT_DEMO=1 SUPPORT_FILE=./demo-state.json go run .
```

打开[用户端](http://127.0.0.1:18361/)输入“记录没了”，选择播放或下载记录，尝试评价和转人工。在[运营工作台](http://127.0.0.1:18361/#ops)查看问答并回复。按 Ctrl+C 停止。Windows 和 PostgreSQL 17 的初始化步骤见[本地开发](docs/本地开发.md)。

## Linux 与 Kubernetes

前端构建完成后，在本目录运行以下命令。它们分别构建 Linux amd64 镜像和离线渲染 Kubernetes 基础清单。集群部署需关闭演示模式，提供外部 PostgreSQL、共享签名密钥、运营口令和真实 HTTPS 域名。

```sh
docker build --platform linux/amd64 -t support-hub:1.0.0 .
kubectl kustomize deploy/base
```

## 文档

在 GitHub 阅读[文档目录](docs/README.md)，或下载后在浏览器打开[离线文档中心](docs/index.html)。

- 评审可从[一页纸](docs/云答智能客服-架构与质量验收.pdf)、[方案选型](docs/方案选型.md)与[系统架构](docs/系统架构.md)开始。
- 运行前请阅读[部署指南](docs/部署指南.md)与[运维手册](docs/运维手册.md)。预编译程序和镜像仅随离线交付包提供。
- 研发可查[系统设计](docs/系统设计.md)、[本地开发](docs/本地开发.md)、[多端接入](docs/多端接入.md)及[微信小程序接入](docs/微信小程序接入.md)。

默认本地检索。云模型、真实会员账户与支付系统、目标集群和微信主体均需另行配置或对接。当前数据库使用整份 JSONB 快照，放量前应压测并评估拆表。
