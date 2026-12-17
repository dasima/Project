# Project

个人项目集合。每个项目放在独立目录中，分别维护依赖、环境配置、数据库、部署文件和文档。

## 子项目

- [Parcelink 集运系统](projects/parcelink/README.md)：Python / Django + PostgreSQL 集运查询与运营管理 Demo，支持客户登录、运单轨迹、多个客户账号与管理后台。
- [实操考试录像工作台](projects/exam-recording/README.md) — 多机位录制、自动分段和录像归档原型。
- 供需协同平台，支持产品发布与维护、采购搜索与需求提交、智能匹配与推荐理由。[供需桥](supply-link/README.md)
- [择途志愿](gaokao-local/README.md) — Java / React 高考志愿规划演示，支持模拟分数与位次预测、兴趣测评报告和招生数据清洗。
- [织序服装商品工作台](fashion-studio/README.md) — 本地服装设计工具，支持 3D 模特换装和姿势调整、PSD 分层导出，以及商品目录按 SKC 批量改名。
- [界首复合肥发货系统](jieshou-logistics-go/README.md) — 基于 Go、PostgreSQL 和 Kubernetes 的发货工作台，覆盖订单接入、配载、称重、出厂和签收，支持应用多副本部署及数据库主备切换。
- [栖选商城](projects/retail-studio/README.md) — 基于 Go 和 SQLite 的自营 B2C 商城，H5、Android、iOS 和微信小程序共用商城与交易服务，支持商品交易、会员积分、价格管控、一级推广返佣、直播带货、秒杀和展厅自提。
- [商桥电商客服工作台](projects/commerce-desk/README.md) — 集中处理拼多多与抖店会话，查看订单和物流，并通过 Dify 生成待人工确认的回复草稿。
- [机动车安全服务出单工作台](projects/insurance-issuer/README.md) — 基于 Python 和 SQLite 的 Windows 单机出单工具，支持实时预览、草稿保存、出单记录查询，以及按模板导出 Excel 和打印为 A4 PDF。
- [AI 无人直播系统](projects/ai-live-go/README.md) — 基于 Go 的直播播报工作台，包含 Web 管理后台和安卓客户端工程，支持客户与渠道开户、算力分配、播报统计、大模型生成话术和语音合成。
- [俄罗斯独立站](projects/russia-store/README.md) — 基于 WooCommerce 的商城对接插件，支持旧站支付和物流、马帮 ERP 库存与订单同步，以及独立切换支付和物流渠道。
- [剧查查 · 微信小程序短剧版权预查](projects/drama-check/README.md) — 提审前按剧名、别名或剧情简介检索本机剧库，批量核对历史反馈，并可导入本账号的微信审核备注。
- [帧光剧场](projects/wechat-drama/README.md) — 微信原生短剧小程序，支持搜索、选集、自动连播和断点续播，配套 Node.js 与 SQLite 管理后台，可批量上传视频、调整集序和上下架短剧。
- [抓斗天车自动化系统](projects/crane-yard/README.md) — 基于 Node.js 和 SQLite 的料场数字孪生仿真系统，支持三维料场与历史回放、双天车调度、设备监控、库存记账、报警处置和统计报表。
- [素叶拍卖微信小程序](projects/suye-auction/README.md) — 和田玉限时拍卖本地演示，包含原生微信小程序、买家网页、运营后台和 Node.js / SQLite 服务，支持实时与代理出价、延时结拍、保证金管理和送拍结算。
- [chy 多模型聊天与 API 网关](projects/chy-gateway/README.md) — 基于 Go、PostgreSQL 和 Redis 的多模型聊天与开发者 API 平台，支持在同一会话中切换 GPT、Claude、DeepSeek、通义千问、MiniMax 和 Grok，按用量计费，并提供 Prometheus 监控和 Kubernetes 部署配置。
- [循迹 TracePilot · 研发排障助手](projects/tracepilot/README.md) — 基于 Go、PostgreSQL 和 pgvector 的只读排障 Agent，关联日志、指标、调用链和发布记录，检索故障手册并生成带证据引用的报告，支持回归评测和团队权限管理。

集运系统的启动入口：

```sh
cd projects/parcelink
# 按该目录 README 配置 .env 并启动。
```

## 新增项目的约定

1. 在 `projects/<project-name>/` 下创建新项目，使用简短的小写英文目录名。
2. 项目内提供独立 `README.md`，说明依赖、初始化、启动、测试和部署方式；环境模板与部署文件也放在项目内。
3. 总仓库只保留一个 `.git/`；子项目直接作为普通目录管理，不再执行 `git init`。需要独立仓库时，再单独评估拆分或 Git submodule。
4. 更新本页的项目索引。CI 放在 `.github/workflows/`，按项目目录过滤触发；每个任务在对应子目录执行。
5. 实际密码、私有环境文件、数据库备份、依赖缓存和运行产物不提交；提交环境示例、数据库迁移和必要的构建源码。

每个项目使用自己的部署环境和数据卷。更新某个子项目不会自动发布其他项目。

## 原有内容

保留既有目录和文件：[Python 脚本](python/)、[Shell 脚本](shell/)、[C++ 示例](test.cpp) 和 [markdown 文件](markdown)。新增集运系统不改变这些内容。



