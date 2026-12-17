# DbSphere v5.3.0 MySQL 家族高可用

- MySQL 8.4 时间线展示 GTID、半同步和复制线程。持续待应用的 GTID 与中断通道可回查原始采样。
- MariaDB 11.4 展示副本 GTID 模式、半同步和超出配置延迟的时间。恢复核对原通道与源端身份。
- GreatSQL 8.0 核对 MGR 组、在线主成员及写入口的实际落点。时间线联动组复制及入口事件。
- 提供 Linux amd64 和 arm64 三类签名离线包、静态 pgBackRest、SHA-256 清单和 CycloneDX SBOM。
- 运维修复同步到主分支。`dbsphere-monitor-go` 使用的数据库账号继续保持只读最小权限。HighGo 4.5.9 对超级用户专属的 `pg_replication_origin_status` 不再执行失败查询，并将 `pg_stat_subscription_stats` 的缺失显示为版本不支持。

升级沿用已有数据与配置。GreatSQL 写入口可在对应资产中选填。 [接入与权限](MYSQL_FAMILY.md#高可用时间线) · [支持矩阵](SUPPORT_MATRIX.md)
