# DbSphere v4.18.0

- 新增 MariaDB 11.4 写入口的只读探测，核对实际后端 `server_id`、可写角色和复制通道状态。
- 新增 SQL Server 2022 Always On 可用性组的入口、实际后端、主备角色、同步和重做队列观测。
- 主备时间线展示入口误连、角色恢复、复制追平和事件窗口原始证据覆盖情况。可打开原始采样并返回原事件。
- 提供 Linux amd64 和 arm64 标准容器、Grafana 增强和原生 systemd 离线包，附 SHA-256 清单及 Ed25519 签名。

[跨引擎主备接入](HA_ENTRY.md) · [支持矩阵](SUPPORT_MATRIX.md) · [离线部署](OFFLINE_DEPLOYMENT.md)
