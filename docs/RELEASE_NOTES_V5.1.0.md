# DbSphere v5.1.0 OpenTelemetry 全链路增强

- OTLP JSON 接入保存应用版本、传输、消息系统和数据库客户端关系。
- 事件诊断区分已声明采样、未声明采样、时间不可信、链路断点和未知依赖版本。
- 原始 Trace 入口展示新增字段，并可返回原事件。采集、监控、告警和规则诊断无需 AI。
- 提供 Linux amd64 与 arm64 三类签名离线包、静态 pgBackRest、SHA-256 清单和 CycloneDX SBOM。

升级会创建 trace_spans 的质量字段并保留历史 Span。 [OpenTelemetry 手册](OPENTELEMETRY.md) · [支持矩阵](SUPPORT_MATRIX.md)
