# SQL Server 2022 单实例纳管

在「资产与实例 → 纳管实例」选择 SQL Server 2022，填写目标数据库、证书匹配的主机名、TCP 端口及专用 SQL 登录。默认端口为 `1433`。建议为需要监控的数据库分别建立资产。实例版本识别使用 `SERVERPROPERTY`，接入范围为自托管 SQL Server 2022（16.x）。

DbSphere 通过 TLS 1.2 或更高版本校验证书链和主机名。由私有 CA 签发时，在 DbSphere 的 Compose 或 systemd 环境文件中设置 `DBSPHERE_SQLSERVER_CA_PEM_BASE64` 为 PEM CA 链的单行 Base64 编码，并重启 DbSphere。未设置时使用系统证书信任库。

为专用账号创建 SQL 登录和目标数据库用户，授予访问目标库及读取动态管理视图的权限。

```sql
USE master;
GRANT VIEW SERVER PERFORMANCE STATE TO [dbsphere_monitor];
GO
USE [业务数据库];
CREATE USER [dbsphere_monitor] FOR LOGIN [dbsphere_monitor];
GO
```

专用监控账号只需连接权限及上述观测授权。采集器执行固定的 `SELECT`，采样不保存 SQL 正文、登录凭据或文件路径。

| 数据源 | 指标与范围 |
| --- | --- |
| `sys.dm_exec_requests`、`sys.dm_exec_sessions` | 目标库用户请求、等待类型及耗时。返回正数阻塞会话 ID 和 `LCK_M_*` 等待时记录直接阻塞关系。 |
| `sys.dm_db_log_space_usage` | 目标库事务日志当前占用和总量。 |
| `sys.dm_io_virtual_file_stats(DB_ID(), NULL)` | 目标库文件级累计读写次数、字节数及读写等待时长。 |

在原资产执行「采集」复检连接、TLS 和视图权限。权限不足时，资产页显示采样来源与缺口。恢复授权后继续在原资产采集。观察到阻塞时可从「SQL Server 专项诊断」进入事件，再从时间线下载报告或打开触发与恢复样本。恢复由成功的阻塞视图采样确认，权限缺失时事件保持原状态。文件 I/O 与日志空间是同期指标。

AI 证据助手可引用事件及脱敏后的阻塞计数。规则诊断与证据导出可以单独使用。详细兼容和实库范围见[支持矩阵](SUPPORT_MATRIX.md)。
