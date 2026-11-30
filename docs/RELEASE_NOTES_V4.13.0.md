# DbSphere v4.13.0

- 新增 OceanBase 社区版 4.3.5 LTS MySQL 模式租户纳管。支持逐个登记、批量导入、首采与原资产复检。只读采集集群和租户身份、资源单元、会话可见范围和 SQL 审计窗口。
- 单个租户达到慢请求阈值时生成事件。恢复依据来自同一集群、同一租户的非重叠采样窗口。审计停用、空窗口、权限缺口或窗口截断保留待核查状态。
- OceanBase 专项诊断显示已观测到的请求证据、同期会话和资源指标及采集缺口。可沿同一事件 ID 回查触发和恢复的原始采样，下载 Markdown 报告。未接入模型时，规则核查仍可使用。
- 提供 Linux amd64 和 arm64 的标准容器包、Grafana 增强包及原生 systemd 包。附 SHA-256 校验清单、Ed25519 签名及静态 pgBackRest 2.60.1 离线包。部署端无需 Node.js。

[OceanBase 接入与权限](OCEANBASE.md) · [支持矩阵](SUPPORT_MATRIX.md#oceanbase-社区版-435) · [离线部署与签名校验](OFFLINE_DEPLOYMENT.md)
