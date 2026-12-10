# AI 无人直播系统

Go 1.24 服务内嵌 Web 管理后台和客户直播工作台。安卓工程通过原生 WebView 加载同一套客户界面。服务运行在单进程内，账号、余额和流水保存在本地数据目录。

## 本地启动

在本目录打开 PowerShell，设置管理员的初始密码并启动演示。

```powershell
$env:LIVE_DEMO = '1'
$env:LIVE_ADMIN_PASSWORD = Read-Host '设置至少 12 字节的管理员初始密码'
go run .
```

浏览器打开 [管理后台](http://127.0.0.1:8080/) 或 [客户工作台](http://127.0.0.1:8080/app)。初始管理员账号默认为 `admin`。系统首次创建数据目录时写入初始账号，后续启动读取已保存的账号数据。

1. 管理员在「账号与算力」开通渠道账号并分配算力。
2. 渠道账号登录后开通客户账号，从自己的余额分配点数。
3. 客户登录，创建直播间，填写商品资料并开始播报。选择「播放语音」可试听，或选用仅提词模式。
4. 查看客户余额、渠道流水和后台生成段数。每段成功发布的话术扣 1 点，失败不扣点。重复提交同一算力分配请求只入账一次。

演示模式使用内置文案和浏览器的中文系统语音。仅提词模式可在没有可用系统语音的设备上验证业务流程。

## 接入模型和语音服务

将 `LIVE_DEMO` 设为 `0` 并按实际供应商配置环境变量。Go 服务在运行时按段调用大模型生成话术，校验后请求 MP3 合成，并向客户工作台提供可播放的音频。

| 环境变量 | 说明 |
| --- | --- |
| `LIVE_LLM_URL` | OpenAI 兼容 API 基址，默认 `https://api.openai.com/v1`，请求 `POST /chat/completions` |
| `LIVE_LLM_KEY`、`LIVE_LLM_MODEL` | 文本服务密钥和模型名称 |
| `LIVE_TTS_URL` | 语音 API 基址，默认使用文本服务基址，请求 `POST /audio/speech` |
| `LIVE_TTS_KEY`、`LIVE_TTS_MODEL` | 语音服务密钥和模型名称。同一基址可复用文本服务密钥 |
| `LIVE_DEFAULT_VOICE` | 默认音色标识，默认 `alloy` |
| `LIVE_ADDR` | HTTP 监听地址，默认 `127.0.0.1:8080` |
| `LIVE_SECURE_COOKIE` | 经 HTTPS 反向代理对外提供服务时设为 `1`。代理需保留客户端请求的 Host |
| `LIVE_DATA_DIR` | 数据和音频目录，默认 `data`。每个目录由一个正在运行的 Go 进程独占 |
| `LIVE_MAX_ROOMS` | 同时执行的播报任务上限，默认 `4` |
| `LIVE_ADMIN_USER`、`LIVE_ADMIN_PASSWORD` | 首次启动所用的管理员账号和密码 |

## 安卓工程

使用 Android Studio 打开 `android` 子目录，选择 JDK 17 和 Android SDK 35，使用 Gradle 8.9 或兼容版本同步并运行。默认调试包访问模拟器宿主机的 `http://10.0.2.2:8080/app`。

有本地 Gradle 命令时，可以这样生成指定服务地址的调试包。

```powershell
gradle -p android assembleDebug '-PliveServerUrl=https://live.example.com/app'
```

## 验证和交付范围

```powershell
go test -count=1 ./...
go vet ./...
```

端到端接口测试覆盖客户和渠道开户、重复分配请求、跨租户访问隔离、模型及语音接口、播报扣减和持久化。当前版本的语音输出在客户工作台播放。抖音、视频号、快手与小红书的平台授权、直播间接入、弹幕、商品卡和平台数据回传，以及支付、音色克隆和生产级部署仍需实现或联调。
