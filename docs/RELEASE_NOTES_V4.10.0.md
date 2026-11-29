# DbSphere v4.10.0

- 新增 MariaDB 11.4 LTS 只读纳管。支持产品识别、连接状态、InnoDB、SQL 指纹及异步复制。通过原始采样核对复制异常和追平。
- 新增 GreatSQL 8.0 社区版只读纳管。在资产和专项诊断页面查看 MGR 成员状态与读写角色。成员状态变化可沿同一事件回看触发与恢复。
- 扩充复制事件的 AI 证据范围。保留无模型的规则诊断与原始证据入口。
- 提供 Linux amd64 和 arm64 的标准容器、Grafana 增强和原生 systemd 签名离线包。发布页同时提供校验清单和静态 pgBackRest 工具。
- v4.10.0 启用新发布公钥。升级前核对新指纹。v4.9.0 的验签和回退沿用该版本的历史公钥。

升级时先备份 PostgreSQL 18 监控库和部署配置。 [接入权限](MYSQL_FAMILY.md) · [支持矩阵](SUPPORT_MATRIX.md) · [离线部署与验签](OFFLINE_DEPLOYMENT.md#执行前核对发布签名)
