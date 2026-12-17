# TracePilot · Go 排障实验室

目标是自己读懂并实现可恢复的单 Agent，以及有证据约束的 RAG。练习使用虚构网关快照、脚本模型和本机数据库。CLI 可以显式接入兼容的模型与向量服务。

## 建议从这里开始

1. 运行 `.\tracepilot-lab.exe -mode compare -case conflict`。无需安装 Go、Docker 或模型，三份结果中都应保留当前的首字节超时线索。
2. 运行 `.\start-lab.ps1`，打开 [本机工作台](http://127.0.0.1:8932/)。需要 Docker Desktop。如果已经有预览运行，直接使用预览。
3. 先看 [第二阶段 · 可恢复执行](PHASE2.md)，做一次回包丢失、一次 Worker 接管。再看 [第三阶段 · 知识与上下文](PHASE3.md)，用同一题对照三条检索路径。
4. 想补原生工具调用时参阅 [第一阶段](PHASE1.md) 和 [静态回放](lesson.html)。[完整团队版设计](design/SYSTEM_DESIGN.md) 描述后续演进，已实现的范围以各阶段实战指南为准。

```powershell
go run ./cmd/lab -mode compare
go test -count=1 ./...
go vet ./...
.\start-lab.ps1 -Mode test
```

源码要求 Go 1.24+。压缩包附 Windows x64 可执行文件和依赖源码。普通单元测试默认跳过数据库集成测试，最后一条命令用独立临时库跑 PostgreSQL 16 验收。包中不附带本机密码、运行数据或生产配置。
