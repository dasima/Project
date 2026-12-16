# 模型账号、价格和项目授权

[生产模板](../config/accounts.production.json) 中三个账号均关闭，授权列表为空，预填了[八个候选模型 ID 和三个兼容别名](model-catalog.md)，采购价和销售价留空。直接同步该模板会停用已有生产渠道。请先导出当前配置，按环境维护一份完整快照。开发、测试和生产应使用独立数据库。

| 公开别名 | 账号示例 | 适配器 | API Pod 从 Secret 读取的变量 |
| --- | --- | --- | --- |
| `chy-deepseek` | `deepseek-main` | `deepseek` | `CHY_PROVIDER_DEEPSEEK_KEY` |
| `chy-gpt` | `openai-main` | `openai` | `CHY_PROVIDER_OPENAI_KEY` |
| `chy-claude` | `anthropic-main` | `anthropic` | `CHY_PROVIDER_ANTHROPIC_KEY` |
| `chy-mock` | `local-mock` | `mock` | 无，仅限本地联调 |

OpenAI 账号使用获授权的模型 API。Claude Code 通过 Anthropic Messages 接口访问授权模型，详见[客户端接入](clients.md)。个人订阅、网页登录会话和客户端令牌均不能用作上游 API 凭证。供应商合同、支持地区和数据跨境处理条件须在上线前单独核实，代码只核查已录入的授权信息。

## 新增或修改账号

1. 从已审核的生产快照复制出候选版本。`CHY_CONFIG` 指向该 JSON 文件。Kubernetes 中 `chy-accounts` ConfigMap 提供 `accounts.json`，`chy-providers` Secret 仅在 API 进程内注入。不要将密钥写入 JSON、数据库、命令行或日志。
2. 在 `accounts` 中添加账号，使用唯一的 `name`。`provider` 只接受表中三个生产适配器，访问地址固定在适配器中。`secret_ref` 填 `CHY_PROVIDER_` 开头的环境变量名。每个独立账号使用独立变量。变更供应商或变量名时创建新渠道并停用旧渠道。
3. 将 `contract_ref` 设置为可追溯的合同编号。确认允许转售才设置 `resale_allowed=true`。`valid_until` 使用带时区的 RFC 3339 时间。`allowed_regions` 仅列入合同准许的两位大写地区代码。生产不接受通配符或 `DEMO`。入口必须覆盖来自终端的地区头，按已经核验的真实服务地区判定。无权限或不明确的地区拒绝服务。
4. 在 `models` 确认公开别名、上下文上限 `context_limit`、最大输出 `max_output_tokens` 和输入输出销售价。将 `routes[].upstream_model` 填为供应商账号实际获准调用的模型 ID，补齐两项采购价。所有单价使用每百万 Token 的人民币微元整数，1 元等于 1,000,000 微元。`null` 表示未配置，零代表明确的免费定价。使用其他币种采购时，应先按照财务确认的汇率换算。
5. `routes[].priority` 从小到大排序。多个渠道可指向同一公开别名，要求供应商及上游模型相同。各渠道可以有不同的采购价、合同、密钥和授权地区。检查完后才设置账号 `enabled=true`。
6. 在 `grants` 中逐条列出有效的租户、项目和公开别名组合。租户和项目必须已存在且启用，项目必须属于指定租户。以下对象中的 UUID 仅用于展示格式，部署前替换为实际项目返回的 ID。

```json
{
  "tenant_id": "ffc252c8-df96-48b8-acb7-edc78a2dfaed",
  "project_id": "ac02247a-bce3-418c-9d03-808b13759ece",
  "model_id": "chy-claude"
}
```

## 按供应商和模型组隔离

在 `models[]` 中设置 `model_group`。省略时默认使用路由中的 `upstream_model`。同一供应商下共享上游配额的模型可归为一组，同一个上游模型的不同别名必须同组。项目原有 RPM 和并发阈值将分别应用到每个组，跨组总容量可能上升。

在顶层 `group_limits` 中可配置跨项目共享上限。生产模板默认留空，示例和切换方法见[分组限流手册](rate-limiting.md)。新旧版本或不同组名的实例同时接流时可能分别计数，升级和回退时请先排空受影响的流量。

## 发布和撤销

- 首次安装由迁移账号执行 `migrate`，应用在事务锁内执行内嵌 SQL 并写入 `chy.schema_migrations`。重复执行核验版本及 SHA-256。已存在但未登记的 `chy` 命名空间或校验差异会阻止安装。不要直接用独立 SQL 预建该命名空间。版本校验针对迁移文件，生产还应独立检查对象和权限漂移。
- 先对照候选版本审核将停用的渠道、调整的单价和撤销的授权。按照[部署步骤](deployment.md)更新 Secret 和 ConfigMap，运行 `bash deploy/release.sh sync`，再滚动重启 API。同步任务不需要上游密钥，API 启动时才解析已启用账号的凭据。密钥缺失或含首尾空白会阻止新实例启动。
- `sync` 在一个事务内同步整个环境。生产中缺席或禁用的渠道不可继续路由。对文件中列出的模型，生产 `grants` 全量覆盖现有项目授权，空数组撤销所有这些模型的项目授权。只要一条授权的租户或项目不匹配，整个同步就回滚。删除模型时请先保留模型条目、关闭对应路由并移除授权，核实生效后再从下一版文件移除。
- 成功同步会保留既有请求引用的历史路由。销售价格变化时追加价格版本，已受理的请求使用原先锁定的价格。同步相同快照可重复执行。紧急停用账号时关闭 `enabled` 并同步，在供应商处撤销受影响的密钥。回滚时恢复经过复核且仍有效的配置快照，同步后重新发布 API。
- 单纯轮换密钥时保持 `secret_ref` 不变，先在上游创建新凭证并更新 Secret，滚动重启并验收所有 API 实例，再撤销原凭证。检查授权项目的 `GET /v1/models` 和小额请求，同时确认未授权项目及过期合同不能调用。

## 本地验证

[本地配置](../config/accounts.local.json) 只允许 `mock`，地区限定为 `DEMO`。开发模式拒绝真实上游，生产模式拒绝 mock。开发环境初始化逻辑在同步后授予演示项目访问权。八个模拟模型按预设问答和关键词返回文本，使用不同的示例费率。保留的 `chy-mock` 固定返回 `OK`，输入和输出各为 1 Token，按示例价格共扣 40 微元。供应商可用性和实际费用需另行验收。
