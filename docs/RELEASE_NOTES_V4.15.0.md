# DbSphere v4.15.0

- 新增 MongoDB Community 8.0 单节点及副本集观测，支持 SCRAM 认证、TLS 证书校验及专用监控账号。
- 采集连接、累计操作数、WiredTiger 缓存、成员应用进度和选举状态，按副本集 ID 关联触发和恢复证据。
- MongoDB 专项诊断显示原始采样、连接缺采、权限缺口和事件回链。未配置 AI 模型时仍可使用规则核查。
- 提供 Linux amd64 和 arm64 的标准容器、Grafana 增强和原生 systemd 离线包，附 SHA-256 清单和 Ed25519 签名。

[MongoDB 接入与权限](MONGODB.md) · [支持矩阵](SUPPORT_MATRIX.md#mongodb-community-80) · [离线部署](OFFLINE_DEPLOYMENT.md)
