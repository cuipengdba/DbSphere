# DbSphere v4.16.0

- 新增 ClickHouse 26.8 单节点和一分片双副本观测，采集节点身份、分区与片段、合并、磁盘和副本队列。节点查询日志有界读取并去重。
- 副本积压与容量事件关联触发采样、规则诊断和恢复证据。
- 新增 Apache Doris 3.x FE 与 BE 指标接入，采集查询延迟、组件状态和存储容量，并观察端点失联及恢复。
- 采集异常和恢复记录可在同一事件的证据时间线上打开原始采样，并从采样页返回原事件。
- 提供 Linux amd64 和 arm64 标准容器、Grafana 增强与原生 systemd 离线包，附 SHA-256 清单和 Ed25519 签名。

[分析库接入](ANALYTICS_ENGINES.md) · [支持矩阵](SUPPORT_MATRIX.md) · [离线部署](OFFLINE_DEPLOYMENT.md)
