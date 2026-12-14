# 商桥电商客服工作台

在同一工作台处理拼多多与抖店会话，查看关联订单和物流，使用 Dify 生成草稿。客服可采用或编辑草稿，确认后再发送。应用依赖 Node.js 24，使用内置 SQLite 持久化，无需安装第三方包。

## 本地运行

进入本项目目录后运行：

```powershell
node --env-file-if-exists=.env server.mjs
```

打开 [本地工作台](http://127.0.0.1:8788/)。默认载入两个演示店铺的七个会话及关联订单，生成本地示例回复。演示回复、已读和会话状态保存在 `runtime/demo.sqlite`。可通过环境变量 `PORT` 调整端口。

## 配置 Dify

1. 使用 Docker Compose 部署 Dify，或使用已有的 Dify 实例。[官方自托管指南](https://docs.dify.ai/en/self-host/quick-start/docker-compose)
2. 在 Dify Studio 导入 [工作流模板](dify/reply-workflow.yml)，在模型节点选用已启用的模型。模板默认选择 OpenAI 的 `gpt-4o-mini`。用自己的店铺规则创建知识库，可参考 [知识库样例](dify/knowledge.md)。如需检索规则，在输入和模型节点之间加入「知识检索」，以 `question` 为查询并绑定店铺知识库，将检索结果绑定到模型节点的上下文。
3. 测试工作流并发布，在 API 访问页取得应用密钥。将 `.env.example` 复制为 `.env`，配置 `DIFY_BASE_URL`（例如 `http://localhost/v1`）和 `DIFY_API_KEY` 后重启。工作台提交两个字符串输入 `question`、`context`，读取字符串输出 `reply`。
4. 在工作台打开一个会话并点击「生成建议」。Dify 会收到该会话最近五条消息的部分文本、渠道和订单摘要。账号、店铺、客户编号、订单编号及物流单号字段保留在工作台。真实数据流转及模型提供商应按商家的数据处理要求配置。

## 联调拼多多与抖店

应用提供两套独立的接入配置，正式模式通过商家网关与平台交互。网关需要根据店铺开放权限实现平台授权、签名、令牌续期、平台回调验签以及平台数据转换。工作台已经实现网关客户端、回调验权、消息落库、按平台和店铺隔离会话、发送去重及订单同步。平台原生接口需要以已获批的应用和店铺联调。

设置 `APP_MODE=live`、`OPERATOR_USER` 和 `OPERATOR_PASSWORD` 后重启。正式模式使用独立的 `runtime/live.sqlite`，并通过 HTTP Basic 登录。发布到内部网络时，通过 HTTPS 反向代理提供访问。应用为单实例、单客服登录。

为拼多多配置 `PDD_GATEWAY_URL`、`PDD_GATEWAY_TOKEN` 和 `PDD_WEBHOOK_TOKEN`。为抖店配置对应的 `DOUYIN_*` 变量。网关接口约定如下。

| 方向 | 方法和路径 | 约定 |
|---|---|---|
| 网关 → 工作台 | `POST /api/webhooks/pdd` 或 `POST /api/webhooks/douyin` | 使用各自的回调 Bearer Token，传入下方的事件对象 |
| 工作台 → 网关 | `POST /messages` | 请求 JSON 包含 `shopId`、`conversationId`、`text`、`clientMessageId`，以 `clientMessageId` 实现幂等。平台确认后返回 `{ "id": "平台消息ID", "at": "带时区的 ISO 8601 时间" }` |
| 工作台 → 网关 | `GET /orders/{id}?shopId={shopId}` | 返回下方 `order` 结构。使用网关 Bearer Token 验权并按店铺获取订单 |

回调中的消息 `id` 在同一个会话内稳定唯一。客服消息回传时，应使用与发送确认一致的 `id`。仅支持文本消息。首次回调提供店铺和客户信息。后续回调可省略这些字段，也可省略 `order`。工作台会保留已绑定订单，同一订单的最新状态通过「订单详情 → 同步平台订单」刷新。金额为人民币元。

```json
{
  "shopId": "store-123",
  "shop": "示例店铺",
  "conversationId": "thread-123",
  "customerId": "buyer-123",
  "customerName": "客户",
  "message": {
    "id": "message-123",
    "author": "customer",
    "text": "订单什么时候到？",
    "at": "2026-12-09T10:46:00+08:00"
  },
  "order": {
    "id": "order-123",
    "status": "运输中",
    "at": "2026-12-08T14:26:00+08:00",
    "product": "无线耳机",
    "variant": "白色",
    "quantity": 1,
    "amount": 299,
    "carrier": "顺丰速运",
    "tracking": "demo-tracking-id",
    "progress": "包裹已离开杭州转运中心",
    "progressAt": "2026-12-09T09:18:00+08:00"
  }
}
```

平台未开放发送权限时，将对应的 `PDD_SEND_ENABLED` 或 `DOUYIN_SEND_ENABLED` 设为 `false`。工作台会提供「复制回复」，客服可到平台后台手动发送。此时仍可通过已配置的网关同步授权订单。

## 验收和交付

在项目目录运行 `node --test tests/flow.test.mjs`，验证演示流程、模拟网关联调、消息去重、数据库重开和环境隔离。

联调验收按店铺确认消息接收、关联订单查询、Dify 草稿生成、人工确认发送和回执。检查演示与正式数据分别持久化，以及应用重启后会话和状态可继续查询。

签署合同可纳入下列条款。

- 本项目定制源码及依法可转让的著作财产权自最终验收之日起归甲方所有。乙方应在验收前交付代码仓库、构建与部署说明、数据库结构、Dify 工作流及第三方组件清单。第三方组件按各自许可证使用。[Dify 许可证](https://github.com/langgenius/dify/blob/main/LICENSE)
- 乙方自最终验收之日起提供连续 12 个月免费维护，覆盖缺陷修复、故障排查与恢复、安全补丁及现有接口常规兼容修复。核心业务故障在服务时段内 2 小时响应，一般问题 1 个工作日响应，具体服务时段及联系人纳入合同附件。维护由签约供应商履行。
