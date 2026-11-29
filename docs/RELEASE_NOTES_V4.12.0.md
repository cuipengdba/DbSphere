# DbSphere v4.12.0

- 新增 Oracle Database 19c 自托管 Linux 单实例纳管。通过 TCPS 校验服务端证书链和主机名，使用只读事务采集实例和 PDB 身份、会话等待、永久表空间及文件 I/O。
- Oracle 专项诊断展示已观测的事务锁阻塞、同期指标和视图采集缺口。事务锁与表空间告警沿同一个事件 ID 关联原始触发采样和恢复采样，并支持下载 Markdown 报告。
- 从原资产发起复检，可核对授权变化和采集恢复。证据助手在模型未配置时运行规则核查，并直接引用触发告警的原始样本。
- 提供 Linux amd64 和 arm64 的标准容器、Grafana 增强及原生 systemd 离线包。随版提供 SHA-256 清单、Ed25519 签名及 pgBackRest 2.60.1 安装包。部署端无需 Node.js。

[Oracle 接入与权限](ORACLE.md) · [支持与验收矩阵](SUPPORT_MATRIX.md#oracle-database-19c) · [离线部署与签名校验](OFFLINE_DEPLOYMENT.md)
