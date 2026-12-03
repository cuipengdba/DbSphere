# DbSphere v5.2.0 PostgreSQL 高可用观测

- 主备时间线同时核对读写入口、数据库直连角色、Patroni 或 CloudNativePG 控制面角色以及 WAL 回放进度。
- 主库记录同步策略和可见的同步流复制副本，PgBouncer 记录当次等待客户端数。无法核对时显示缺采。
- 备库入口异常生成独立事件，支持规则诊断、触发采样、恢复采样和原事件回链。
- 提供 Linux amd64 和 arm64 三类签名离线包、静态 pgBackRest、SHA-256 清单和 CycloneDX SBOM。

升级沿用已有的入口配置和历史采样。原始采样从 v5.2.0 起保留同步策略和可识别的备库 Service 记录。 [接入与权限](HA_ENTRY.md#postgresql-读写入口) · [支持矩阵](SUPPORT_MATRIX.md)
