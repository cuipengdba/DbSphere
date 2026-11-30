# DbSphere v4.14.0

- 新增 TiDB 8.5 LTS 自托管集群纳管。使用 TiDB MySQL 协议进行只读连接，沿用 SQL 性能、事务等待和会话采集。
- 新增 PD 集群身份和 TiKV `/metrics` 端点采集。组件请求设置独立超时，PD 或 TiKV 缺采时保留 SQL 样本并显示信号缺口。
- TiDB 资产、组件状态和 SQL 证据沿同一事件 ID关联。规则诊断在未接入模型时继续运行。
- 提供 Linux amd64 和 arm64 的标准容器包、Grafana 增强包及原生 systemd 包。附 SHA-256 清单、Ed25519 签名和静态 pgBackRest 2.60.1 离线包。

[TiDB 兼容项与权限](SUPPORT_MATRIX.md#tidb-85-lts) · [离线部署与签名校验](OFFLINE_DEPLOYMENT.md)
