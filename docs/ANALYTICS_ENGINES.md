# ClickHouse 与 Apache Doris 接入

## ClickHouse 26.8

每个节点单独登记资产，填写 HTTP 接入端口和需要观察的库。HTTPS 通常为 8443，HTTP 通常为 8123。要求 TLS 时会校验证书链和资产主机名。使用专用只读账号，为登记库授予 `SHOW TABLES` 以查看表元数据。采集账号需要读取 `system.macros`、`system.disks`、`system.parts`、`system.merges`、`system.replicas` 和 `system.query_log`。

库内信号包括活跃片段、分区数、后台合并及当地副本队列。节点 UUID、分片与副本宏为身份依据。查询日志读取该节点最近五分钟已完成的客户端查询，每轮最多 128 条。DbSphere 保存查询和 SQL 指纹、完成时间、耗时和读行数，按节点及查询记录去重。监控账号的查询排除在采集之外。

副本失联、只读、队列达到 8 条或延迟达到 30 秒时可生成副本事件。磁盘可用空间达到 15% 或更低时可生成容量事件。相同节点的后续完整采样确认恢复。权限缺口、采样截断和不可见副本保留待核查证据。

## Apache Doris 3.x

为 FE 和 BE 分别登记资产。数据库字段填写 `fe` 或 `be`，默认指标端口依次为 8030、8040。DbSphere 通过 HTTP GET 读取 `/metrics`，FE 保留连接、查询计数和延迟分位，BE 保留存储路径和容量。可通过可信 HTTPS 代理接入。代理要求 HTTP Basic 认证时填写专用账号和密码。

组件端点不可达时记录采集异常，重新取得该端点可读指标后记录恢复。FE 与 BE 是独立观测地址，页面保留各自采样及原事件回链。历史指标端点可能缺少版本标签，页面按观测结果显示。

[ClickHouse 系统表](https://clickhouse.com/docs/operations/system-tables) · [Doris 官方指标](https://doris.apache.org/docs/3.x/admin-manual/maint-monitor/metrics/)
