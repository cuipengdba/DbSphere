# DbSphere v4.20.0 企业 AI 辅助分析

- 增加组织范围的 AI 用量导出，提供 JSON 和 CSV 两种格式。导出只包含调用 ID、事件 ID、模型、用途、状态、输入字节数、证据 ID 和时间，不包含提示词、回答、凭据或原始 SQL。
- 事件证据助手继续校验事件归属和引用权限，模型不可用、输出不合格、预算耗尽或授权失效时回退到确定性规则诊断。
- 保留可选本地模型和客户 HTTPS 网关。无模型环境仍可运行采集、监控、告警和规则诊断。
- 提供企业 AI 验收记录，覆盖组织隔离、发送字段、事件问答、SQL/主备/恢复专题、手册检索、人工复盘、预算、断连、超时、非法引用、离线部署和升级回滚。

[企业 AI 验收](https://github.com/cuipengdba/DbSphere/blob/v4.20.0/docs/AI_ENTERPRISE.md) · [支持矩阵](https://github.com/cuipengdba/DbSphere/blob/v4.20.0/docs/SUPPORT_MATRIX.md) · [离线部署与验签](https://github.com/cuipengdba/DbSphere/blob/v4.20.0/docs/OFFLINE_DEPLOYMENT.md)
