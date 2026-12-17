# 团队练习库备份与隔离恢复

[backup.ps1](backup.ps1) 适用于 Windows PowerShell 5.1 和本机 Docker Desktop。它只使用 [团队版 Compose 配置](compose.team.yml) 中已经运行的 `database` 容器，不会启动容器、重启服务或切换业务数据库。服务未运行时脚本立即退出。

**验证状态**　2026 年 12 月 17 日已完成一次本机备份、校验和隔离恢复，归档和还原库均为 3 个账号、0 个任务。已核对 SHA-256。尚未用大数据量或运行中任务验证灾难恢复。

## 准备条件

- 在含 `go.mod` 的项目根目录打开 PowerShell。Docker CLI 需连接本机 Windows 命名管道。脚本只接受 Compose 项目 `tracepilot-team` 下唯一的运行中 `database` 容器。
- 容器内使用 PostgreSQL 16 的 `pg_dump`、`pg_restore`、`createdb` 和 `psql`，另需 `awk` 与 `sha256sum`。通过本地 Unix 套接字以 `tracepilot` 角色连接 `tracepilot_team`，不向命令行插入密码。恢复演练需要创建数据库的权限。
- 团队表应已初始化。请为宿主备份、容器临时文件与新建隔离库预留空间。临时文件包含归档和两张表的数据文本，脚本尝试在退出时清理本次生成的三个临时文件。
- 备份包含账号密码哈希、会话记录、问题、证据、文档和审计信息。归档本身未经加密。请限制备份目录的访问权限，另行保存加密副本，不要把 `runtime` 打进源码包。只恢复自己生成并确认来源的可信归档。校验值和文件放在一起时，无法防止二者被同时篡改。

## 1. 生成备份

```powershell
$backup = .\deployments\backup.ps1 -Mode backup
$backup | Format-List
```

脚本在容器私有临时目录内运行 `pg_dump -Fc`，用 `docker cp` 把二进制文件复制到宿主机的 `runtime\backups`。文件名包含 UTC 时间和随机编号。每次生成一对文件，请一起保存。

| 文件 | 内容 |
| --- | --- |
| `*.dump` | PostgreSQL 自定义格式的逻辑备份 |
| `*.dump.json` | 来源库、UTC 时间、字节数、SHA-256、账号数和任务数 |

账号和任务计数从同一份归档里的 `tracepilot.accounts`、`tracepilot.runs` 提取。即使源库在备份完成后又接到新任务，比较基准也不会漂移。若操作中断，只剩下单独的 `.dump` 文件，请不要把它当成通过验证的备份。

## 2. 验证归档

在同一个终端中继续执行。也可以把 `$backup.Archive` 换成指定可信 `.dump` 文件的完整路径。

```powershell
$check = .\deployments\backup.ps1 -Mode verify -Archive $backup.Archive
$check | Format-List Archive,SHA256,Accounts,Runs
```

先核对宿主机的清单和文件，再通过 `docker cp` 复制到新建的容器私有目录，对照容器内外的 SHA-256。随后用 `pg_restore --list` 读取目录，把归档内容解压到 `/dev/null`，并再次核对两张表的 COPY 记录数。此步骤不创建新库。文件完整性检查无法替代真实恢复演练。

## 3. 恢复到随机新库

```powershell
$restore = .\deployments\backup.ps1 -Mode restore -Archive $backup.Archive
$restore | Format-List RestoredDatabase,Accounts,Runs,SHA256
```

脚本先执行与 `verify` 相同的核验，再使用 `template0` 创建 `tracepilot_restore_` 加 32 位随机十六进制字符的新库。脚本不接受自定义目标库，创建失败时不会改用已有库。核对当前数据库名和空白状态后，`pg_restore` 使用单事务及遇错停止选项导入数据。最后比较新库的账号数、任务数与归档内的计数，两项都一致才返回成功结果。

**隔离库会保留。** 脚本不会删除原库或恢复库，恢复失败时也不会自动清理新库。请记录输出的数据库名，确认空间、权限与保留期限。不要把生产 Worker 指向演练库，避免继续执行备份中的未完成任务。若需进一步验证，可由维护人员在该新库只读抽查报告、证据引用、向量与授权关系。

逻辑备份仅覆盖团队数据库。监控系统的数据、模拟 Git 仓库、宿主配置文件、外部模型凭据、数据库集群角色和时间点恢复所需的 WAL 均不在本次演练范围内。
