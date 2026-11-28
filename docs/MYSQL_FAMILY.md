# MariaDB 11.4 和 GreatSQL 8.0 接入

在「资产与实例 → 纳管实例」选择目标引擎，填写数据库服务器地址、端口、用于筛选 SQL 指纹的数据库名和监控账号。正式部署选择验证服务器证书，并让 DbSphere 运行环境信任签发 CA。注册后在原资产执行采样，从专项诊断核对实例身份、读取权限和原始采样。

| 引擎 | 基础只读账号 | 扩展监控授权 |
| --- | --- | --- |
| MariaDB 11.4 | `SHOW GLOBAL STATUS` 提供连接和 InnoDB 计数。 | `PROCESS` 用于 InnoDB 锁与事务视图。`REPLICA MONITOR` 用于复制状态。启用 Performance Schema 后授予 SQL 指纹表的 `SELECT`。 |
| GreatSQL 8.0 | 只读 TCP 会话读取实例身份。 | 授予所需 Performance Schema 表的 `SELECT`。连接和 InnoDB 计数来自 `global_status`，锁关系来自 `data_locks` 和 `data_lock_waits`，MGR 成员来自 `replication_group_members`。 |

MariaDB 的复制诊断读取 `SHOW ALL REPLICAS STATUS`。页面分别展示接收线程、应用线程、落后秒数和配置延迟相关读数。观测到线程中断或额外落后达到 10 秒时产生事件。恢复依据是原通道线程恢复且已观测延迟回到配置允许范围。空值代表缺采。 [MariaDB 复制状态](https://mariadb.com/docs/server/reference/sql-statements/administrative-sql-statements/show/show-replica-status)

GreatSQL 的 MGR 状态来自所连接成员报告的组视图。页面可核对地址、成员状态、角色和版本。恢复证据要求待核验成员重新显示 `ONLINE`。应结合其他成员和对应时段的日志核对异常原因。 [GreatSQL 8.0.32-27](https://github.com/GreatSQL/GreatSQL/releases/tag/GreatSQL-8.0.32-27)

专项诊断提供触发采样、恢复采样和同一事件回链。可选 AI 证据辅助使用脱敏的事件引用与数值信号。未配置模型时仍可查看规则候选和原始证据。 [支持矩阵](SUPPORT_MATRIX.md#mariadb-114-和-greatsql-80)
