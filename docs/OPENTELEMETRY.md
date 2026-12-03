# OpenTelemetry 全链路增强

v5.1.0 通过 POST /v1/traces 接收 OTLP JSON。请求继续使用 Authorization Bearer 和现有 DBSPHERE_OTLP_TOKEN，服务端最多接收 1 MiB、256 条 Span 和 32 个 scope。无模型时仍可接收和展示链路。

应用资源可提供 service.name、service.version、messaging.system 以及 dbsphere.trace.transport。service.version 用于依赖版本核对，传输和消息系统只接受短标识。dbsphere.trace.sampling_probability 是客户端声明值，报告把已声明和未知采样分开。服务、HTTP、gRPC、消息队列和数据库客户端可通过同一父子链路关联到 PostgreSQL、MySQL、Redis、etcd、达梦或金仓资产。

事件诊断中的链路覆盖显示数据库 Span 数、应用版本数、传输或消息依赖数、未声明采样数和时间可信度。Span 的时间超出接收时刻 24 小时会保留为原始数据，并从同期调用关系中标为时间不可信。无法根据资产、父 Span 或租户边界唯一匹配的 Span 会作为缺采或未解析父链列出，不会伪造调用关系。

原始 Trace 页面继续保留服务版本、传输、消息系统、声明采样来源和时间偏差字段。沿事件 ID 可以打开原始 Trace，再返回同一事件。
