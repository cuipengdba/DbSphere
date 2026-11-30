# DbSphere v4.17.0

- Amazon RDS for PostgreSQL 18 兼容接入新增区域和实例标识配置，校验证书、只读会话及 RDS API 返回的实例端点。
- CloudWatch 采集 CPU 利用率、连接数、存储余量与读写延迟，记录单位、采样时间、周期与数据库采样时间差。
- 记录云 API 限频、权限及缺采，再从同一事件查看触发、恢复和原始证据。规则诊断可独立运行。
- 提供 Linux amd64 与 arm64 标准容器、Grafana 增强和原生 systemd 离线包，附 SHA-256 清单和 Ed25519 签名。

[RDS 接入与 IAM 示例](MANAGED_POSTGRESQL.md#amazon-rds-与-cloudwatch) · [支持矩阵](SUPPORT_MATRIX.md) · [离线部署](OFFLINE_DEPLOYMENT.md)
