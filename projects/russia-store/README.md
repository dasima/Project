# 俄罗斯独立站

基于 WordPress 和 WooCommerce 的商城对接项目。插件经统一接口接入旧站支付、物流和马帮 ERP，并支持分别切换支付和物流渠道。历史交易和运单沿用原渠道。

## 启动本地演示

需要 Docker 和 Docker Compose v2。进入项目目录后运行以下命令。PowerShell 使用 `Copy-Item .env.example .env` 复制配置。

```bash
cp .env.example .env
docker compose --profile demo up -d --build
```

打开本地 WordPress 安装页，完成管理员和 WooCommerce 初始化，再按部署文档启用插件、配置支付和配送，以及导入测试库存。[本地安装页](http://127.0.0.1:18080) · [部署方案](部署方案.md)

## 运行自测

从项目目录运行以下命令。自动检查使用 PHP 8.4 和 Python 3.12，完整结账流程使用上述 Docker 环境。

```bash
php tests/protocol.php
php tests/service.php
python -B tests/test_mock.py
docker compose --env-file .env.example --profile demo config --quiet
```

手工用例覆盖商品库存、支付回调、运单轨迹、退款和渠道回退。[自测用例](自测用例.md)

## 部署与对接

部署文档涵盖生产环境、接口约定、后台任务、备份和渠道切换。演示使用模拟服务，真实联调需接入旧站与马帮的实际接口。[部署方案](部署方案.md)

[架构设计](docs/俄罗斯独立站架构设计.md) · [技术选型](docs/俄罗斯独立站技术选型方案.md)
