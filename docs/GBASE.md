# GBase 8a MPP Cluster V9 接入

v4.19.0 内置待验收的 GBase 8a 9.5.3 只读采集适配器。适用目标为协调节点的 SQL 入口。请按实际配置填写端口与数据库，批量导入的端口默认值为 5258。使用专用监控账号，由数据库管理员按目标数据库范围授予只读权限。

| 信号 | 原始来源 | 口径 |
| --- | --- | --- |
| 实例信息 | `VERSION()` 和 `DATABASE()` | 核对 9.5.3 系列和当前库名。 |
| 节点状态 | `SHOW NODES` | 最多保留 64 条计算节点记录，展示在线状态和原始数据状态。 |
| 会话 | `information_schema.PROCESSLIST` | 统计监控账号可见的会话以及非 Sleep 会话，排除采集连接。可见范围受账号权限约束。 |
| 容量 | `information_schema.CLUSTER_TABLE_SEGMENTS` | 汇总当前库可见分片记录的 `TABLE_DATA_SIZE`。结果可能包含副本，口径为可见分片物理数据量。 |

资产页及专项诊断展示采样范围和缺采原因。历史诊断链接到原始采样，连接失败及恢复沿用同一可用性事件。GBase 8a 的实库版本、权限授予、TLS 和节点状态覆盖等待授权环境验收。 [厂商产品资料](https://www.gbase.cn/download/gbase-8a?category=DOCUMENT) · [数据分布与分片容量](https://www.gbase.cn/community/post/3664)
