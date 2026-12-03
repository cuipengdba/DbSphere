# OpenTelemetry 全链路增强

v5.1.0 通过 POST /v1/traces 接收 OTLP JSON。请求继续使用 Authorization Bearer 和现有 DBSPHERE_OTLP_TOKEN，服务端最多接收 1 MiB、256 条 Span 和 32 个 scope。无模型时仍可接收和展示链路。

应用资源可提供 `service.name` 和 `service.version`。HTTP、gRPC、消息队列和数据库客户端分别通过 `http.request.method`、`rpc.system.name`、`messaging.system` 和 `db.system.name` 识别。HTTP、RPC 和数据库也兼容旧属性名。服务与对应版本沿同一父子链路关联到 PostgreSQL、MySQL、Redis、etcd、达梦或金仓资产。 [OpenTelemetry gRPC 语义约定](https://opentelemetry.io/docs/specs/semconv/rpc/grpc/)

事件诊断显示 `dbsphere.trace.sampling_probability` 的声明范围和未声明数量。Span 的结束时间比入口接收晚逾 1 秒时标记时间异常，并避开基于时间的证据匹配。入口接收晚于 Span 结束逾 2 分钟单列计数，可能来自采集延迟或时钟差。时间差和声明概率用于核对采集质量。

在事件的数据库请求路径中查看服务版本、网络或消息协议、采样声明、缺失父链和时间异常。从路径打开原始 Trace 对话框后可返回同一事件。OTLP 接入仅保存用于关联的属性，URL、消息正文和未列出的属性会丢弃。读者的原始 Trace 访问范围沿用关联资产权限。
