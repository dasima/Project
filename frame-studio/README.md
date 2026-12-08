# 帧序 · AI 视频工作室

## 本地运行

使用 Node.js 24 或更新版本。在 `frame-studio` 目录运行以下命令。项目使用 Node 内置模块，启动前无需安装包。

```powershell
node --env-file-if-exists=.env server.mjs
```

打开 [工作台](http://127.0.0.1:4317/)。本地默认创建独立体验账户，提供 1,280 体验算力。创作入口的结果带有演示标记。演示视频使用内置片段。上传、素材隔离、余额、扣费、订单和剪辑导出使用真实本地流程。新注册账户可通过账号菜单登录。数据保存于 `runtime/studio.sqlite` 和 `runtime/media/`。

## 创作和运营

| 功能 | 工作台行为 | 正式接口 |
| --- | --- | --- |
| 原创视频 | 设定模型、画幅、时长，上传图片、参考视频及录音 | Seed 文案接口生成脚本，视频任务接口生成并查询成片。具体参考素材类型取决于模型能力 |
| 视频复刻 | 接收分享文案、视频直链或上传视频，输入人物、道具和场景替换需求 | 视频直链和已解析链接可作为 Seed 视频参考。平台分享链接通过解析网关获取视频 |
| 超级导演 | 选择 3、4 或 5 分钟并生成脚本，提交长视频任务 | Seed 文本接口生成导演脚本，长视频任务交给配置的服务 |
| 智能混剪和剪辑工作台 | 选择图片或视频，重排、裁剪、添加全片或 SRT 分段字幕、导出并存回素材库 | 使用浏览器编解码和音轨混合，通常导出 WebM，格式取决于浏览器。导出时保留页面 |
| 口播数字人 | 提交人物图像或视频，并填写口播文案或上传音频 | 数字人服务提供口型合成 |
| 发布中心 | 选择成片，生成封面、标题和话题，选择发布平台 | 封面和文案可使用 Seed 接口。分发服务负责四个平台的授权、上传、审核状态和回执 |
| 后台管理 | 登录、订单、套餐、到期时间、算力及流水、素材管理 | 管理员核对线下收款后确认订单，系统开通权限并记账。在线支付接口待对接 |
| 应用中心 | 图生文、文生图 | Seed 视觉问答和图像生成接口 |

套餐金额、算力定额和任务扣费当前是示例值，定义于 `public/catalog.js`。原创、复刻、超级导演分别扣 60、80、240 算力。服务端在入队时扣费，任务失败时返还。查看导演脚本、混剪、剪辑和数字人流程不扣平台算力。月度套餐有效期内和买断账户可使用付费生成，余额需覆盖任务费用。

## 配置 Seed 模型

复制 `.env.example` 为 `.env`，在服务端填写 API 地址、密钥及四个实际模型或推理接入点 ID。四个产品名称是工作台展示名称。`SEED_TEXT_MODEL` 用于文案和脚本，可选用支持图像输入的模型以启用图生文。`SEED_IMAGE_MODEL` 用于图片和封面。体验账户使用本地样例。

直连适配器使用兼容 Ark 的 `POST /chat/completions`、`POST /images/generations`、`POST /contents/generations/tasks` 和 `GET /contents/generations/tasks/{id}`。将 `SEED_BASE_URL` 配到带 API 版本的地址。以供应商文档确认真实模型 ID、时长、画幅、图片大小及参考视频和录音能力。

上传给外部服务的素材使用有过期时间的签名地址。填写供应商可访问的 `PUBLIC_BASE_URL` 和独立的 `MEDIA_SIGNING_SECRET`。默认的本地端口不对外提供上传素材。

## 解析、长视频、数字人和发布服务

以 `STUDIO_GATEWAY_URL`、`STUDIO_GATEWAY_KEY` 和逗号分隔的 `STUDIO_GATEWAY_ACTIONS` 启用外部服务。可配置 `resolve,director,avatar,publish`，也可用于 `original,remake,script,describe,imagine,package`。网关协议如下。

- `POST /jobs` 接收 `id`、`workspaceId`、`kind` 和 `input`。使用 Bearer Token 认证。`Idempotency-Key` 与任务 `id` 相同。发布服务按 `workspaceId` 查找已授权的工作空间账号。参考素材列表包含临时签名地址 `assets[].url`。
- 同步返回 `{"status":"completed","result":{...}}`，异步返回 `{"status":"queued","id":"供应商任务 ID"}`。工作台用 `GET /jobs/{id}` 查询。失败返回 `{"status":"failed","error":"原因"}`。
- `resolve` 根据 `input.url` 返回 `result.videoUrl`。`director` 使用 `input.duration` 的秒数及 `input.prompt` 生成并拼接分镜。`avatar` 使用 `input.assets` 和 `input.prompt`。视频任务返回 `result.videoUrl`，可选返回 `imageUrl` 和 `script`。
- `package` 可返回 `result.title`、`result.topics` 和 `result.imageUrl`。`publish` 接收 `input.source.videoUrl`、`title`、`topics`、可选 `coverUrl` 及 `platforms`。平台键为 `douyin`、`kuaishou`、`channels`、`xiaohongshu`。结果数组 `result.platforms` 的条目包含 `platform`、`status` 和可选的 `error`。接入方应逐个平台回报结果。

## 正式部署配置

本地应用面向单实例运行。正式部署时使用 HTTPS 反向代理，设置 `NODE_ENV=production`、`WEB_ORIGIN`、持久卷 `DATA_DIR` 和服务监听地址。设置 `ADMIN_EMAIL` 和 `ADMIN_SETUP_CODE`，用对应邮箱注册，通过注册表单中的「管理员初始化」输入验证码。初始化后可从侧栏进入后台。正式环境关闭体验模式。
