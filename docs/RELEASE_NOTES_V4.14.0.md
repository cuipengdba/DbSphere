# DbSphere v4.14.0

- 新增 TiDB 8.5 LTS 自托管集群纳管。通过 TiDB SQL 入口读取 SQL 请求统计、事务等待和有界的慢查询采样。
- 从 TiDB 的拓扑和存储状态视图核对 PD、TiKV 身份，从其配置的 Prometheus 读取同期指标。保留组件缺采的来源和状态。
- TiDB 资产、组件状态和 SQL 证据沿同一事件 ID 关联。规则诊断在未接入模型时继续运行。
- 提供 Linux amd64 和 arm64 的标准容器包、Grafana 增强包及原生 systemd 包。附 SHA-256 清单、Ed25519 签名和静态 pgBackRest 2.60.1 离线包。

[TiDB 接入与权限](TIDB.md) · [支持矩阵](SUPPORT_MATRIX.md#tidb-85-lts) · [离线部署与签名校验](OFFLINE_DEPLOYMENT.md)
