# TiDB 8.5 LTS 接入

在「资产」中选择「TiDB 8.5 LTS」，登记 TiDB SQL 节点或指向同一集群的 SQL 入口。默认端口为 4000。填写要观察的数据库及专用监控账号。生产环境选择要求 TLS，并在 DbSphere 运行环境信任签发 TiDB 服务证书的 CA。证书名称需匹配资产主机名。

## 采集权限和数据范围

| 观测 | TiDB 数据源 | 所需配置 |
| --- | --- | --- |
| 版本和库名 | `VERSION()`、`DATABASE()` | 专用账号应能连接已登记的数据库。 |
| 集群拓扑和存储状态 | `CLUSTER_INFO`、`TIKV_STORE_STATUS` | SQL 节点须能读取 PD 拓扑。 |
| 事务等待 | `DATA_LOCK_WAITS` | 使用 `PROCESS` 权限读取集群级等待。 |
| SQL 请求和慢查询 | `CLUSTER_STATEMENTS_SUMMARY`、`CLUSTER_SLOW_QUERY` | 开启语句汇总和慢日志，使用 `PROCESS` 读取跨账号慢日志。采集限定到登记库，保留指纹和耗时。 |
| PD 和 TiKV 指标 | `METRICS_SCHEMA` | TiDB 集群已配置 Prometheus，并允许监控账号读取对应指标视图。 |

由 TiDB 管理员创建专用账号，限定登录来源并按上表授权。监控账号只执行采集用的查询及会话设置。SQL 指纹统计不需要业务表写权限，DbSphere 也不会读取业务表内容。评估 `PROCESS` 时应考虑该权限可查看整个集群的活动。

慢查询及组件指标使用 TiDB 时间最近五分钟的数据，每个信号最多保留 64 条记录。DbSphere 只保存 SQL 指纹，保留采样时间、组件地址和视图名供核对。各 TiDB 节点须同步时钟。应从 TiDB 配置的 Prometheus 采集 PD 和 TiKV，保留能匹配拓扑地址的 `instance` 标签。

## 事件和恢复

事务等待视图报告的等待方与持锁方构成已观测的锁关系。慢查询指纹与组件指标提供时间窗内的辅助证据。页面单独显示拓扑匹配、同期指标和缺采。组件数据不可用时仍可查看其他信号和原始采样。

从事件详情打开时间线，进入原始采样，再通过返回按钮回到同一事件。采集到相同拓扑成员、等待视图可读且读数归零后，事件可记录恢复。无权限或查询失败会保留缺采状态。未配置模型时，规则诊断继续提供证据、候选和核对项。

[TiDB 锁等待视图](https://docs.pingcap.com/tidb/v8.5/information-schema-data-lock-waits/) · [TiDB 慢查询视图](https://docs.pingcap.com/tidb/stable/information-schema-slow-query/) · [TiDB 监控视图](https://docs.pingcap.com/tidb/stable/metrics-schema/) · [DbSphere 支持矩阵](SUPPORT_MATRIX.md#tidb-85-lts)
