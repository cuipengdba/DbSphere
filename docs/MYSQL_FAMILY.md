# MariaDB 11.4 和 GreatSQL 8.0 接入

在「资产与实例 → 纳管实例」选择目标引擎，填写数据库服务器地址、端口、用于筛选 SQL 指纹的数据库名和监控账号。正式部署选择验证服务器证书，并让 DbSphere 运行环境信任签发 CA。注册后在原资产执行采样，从专项诊断核对实例身份、读取权限和原始采样。

| 引擎 | 基础只读账号 | 扩展监控授权 |
| --- | --- | --- |
| MariaDB 11.4 | `SHOW GLOBAL STATUS` 提供连接和 InnoDB 计数。 | `PROCESS` 用于 InnoDB 锁与事务视图。`REPLICA MONITOR` 用于复制状态。启用 Performance Schema 后授予 SQL 指纹表的 `SELECT`。 |
| GreatSQL 8.0 | 只读 TCP 会话读取实例身份。 | 授予所需 Performance Schema 表的 `SELECT`。连接和 InnoDB 计数来自 `global_status`，锁关系来自 `data_locks` 和 `data_lock_waits`，MGR 成员来自 `replication_group_members`。 |

MariaDB 的复制诊断读取 `SHOW ALL REPLICAS STATUS`。页面分别展示接收线程、应用线程、落后秒数和配置延迟相关读数。观测到线程中断或额外落后达到 10 秒时产生事件。恢复依据是原通道线程恢复且已观测延迟回到配置允许范围。空值代表缺采。 [MariaDB 复制状态](https://mariadb.com/docs/server/reference/sql-statements/administrative-sql-statements/show/show-replica-status)

GreatSQL 的 MGR 状态来自所连接成员报告的组视图。页面可核对地址、成员状态、角色和版本。恢复证据要求待核验成员重新显示 `ONLINE`。应结合其他成员和对应时段的日志核对异常原因。 [GreatSQL 8.0.32-27](https://github.com/GreatSQL/GreatSQL/releases/tag/GreatSQL-8.0.32-27)

专项诊断提供触发采样、恢复采样和同一事件回链。可选 AI 证据辅助使用脱敏的事件引用与数值信号。未配置模型时仍可查看规则候选和原始证据。 [支持矩阵](SUPPORT_MATRIX.md#mariadb-114-和-greatsql-80)

## 高可用时间线

v5.3.0 在主备时间线显示 MySQL 8.4、MariaDB 11.4 和 GreatSQL 8.0 的复制及入口证据。MySQL 和 GreatSQL 的 GTID 状态来自已接收事务是否属于本机已应用集合。MySQL 对同源同通道的持续待应用状态记录复制异常。MariaDB 展示通道配置的 GTID 模式和超出配置延迟的秒数。恢复核对原通道和已知源实例身份。

源端和副本的半同步状态由各自服务器的全局状态变量提供。源端已配置但运行状态关闭时，页面显示当时的实际状态，并在可读时列出确认副本数和退出次数。 [MySQL 半同步监控](https://dev.mysql.com/doc/refman/8.4/en/replication-semisync-monitoring.html) · [MariaDB 半同步状态](https://mariadb.com/docs/server/ha-and-performance/optimization-and-tuning/system-variables/semisynchronous-replication-plugin-status-variables)

在 GreatSQL 资产选择「GreatSQL MGR 写入口」，填写实际主机和端口。入口探测账号需要读取 `performance_schema.replication_group_members`。成功探测需核对实际连接命中与资产同组的在线主成员。成员或组信息缺采时，页面显示后端身份待核对。 [GreatSQL MGR 成员角色](https://greatsql.cn/docs/8.0.32-27/en/5-enhance/5-2-ha-mgr-arbitrator.html)
