# DbSphere

**全域数据库智能运维管理平台**

[![当前正式版 v5.3.0](https://img.shields.io/github/v/release/cuipengdba/DbSphere?label=%E5%BD%93%E5%89%8D%E7%89%88%E6%9C%AC&color=238636&style=flat-square)](https://github.com/cuipengdba/DbSphere/releases/latest) [![Apache License 2.0](https://img.shields.io/badge/License-Apache--2.0-4C778A?style=flat-square)](LICENSE)

DbSphere 面向同时管理多种数据库的 DBA、SRE 和平台运维团队，提供可在客户环境内自托管的资产管理、监控告警和故障调查工作台。数据库、缓存、Linux 主机与 Kubernetes 的观测数据可以在同一事件中核对。从监控曲线进入告警事件，沿同一个事件 ID 查看根因候选、原始采样或日志、处置记录及恢复证据。

**[下载正式版](https://github.com/cuipengdba/DbSphere/releases/latest)** · **[Gitee 镜像与发行版](https://gitee.com/dbaer/dbsphere/releases)** · **[快速开始](docs/QUICK_START.md)** · [支持矩阵](#支持矩阵) · [界面预览](#界面预览) · [企业自托管](#企业自托管与-ai) · [v5.3.0 版本说明](docs/RELEASE_NOTES_V5.3.0.md)

v5.3.0 增强 MySQL 家族高可用观测。时间线展示 GTID、半同步状态和 GreatSQL MGR 写入口，复制断点和追平通过原始采样关联到同一事件。 [接入与权限](docs/MYSQL_FAMILY.md)

v5.3.0 运维修复已同步到主分支。只读监控账号继续使用 `pg_monitor` 和目标端可授予的最小权限。HighGo 4.5.9 对超级用户专属的逻辑复制来源视图显示为未支持，不再向数据库日志发起必然失败的查询。

v5.0.0 增加组织级服务目录。可将数据库、缓存与 Kubernetes 资产关联到应用服务和负责人，按月核对可用性、采样覆盖、确认与恢复时限、维护窗口和错误预算。已保存的报告保留当时的服务定义，并可从原始采样返回同一事件。 [服务报告手册](docs/SERVICE_OPERATIONS.md) · [v5 路线图](docs/ROADMAP_V5.0_V5.10.md)

[![DbSphere 资产监控大屏，可按引擎与实例查看采集覆盖和指标趋势](docs/images/wallboard.png)](docs/images/wallboard.png)

## 用 DbSphere 处理什么问题

| 运维场景 | 工作台中的操作 |
| --- | --- |
| 批量接入新实例 | 保存首采结果和权限缺口。补齐网络、TLS 或采集权限后，使用原资产 ID 复检并核对新旧采样。 [资产接入](docs/ASSET_READINESS.md) |
| 定位慢 SQL 和阻塞 | 按指纹对比等长窗口的调用量、延迟和执行计划，查看锁等待和慢日志原文，调优后在原事件复测。 [SQL 性能对比](docs/SQL_PERFORMANCE_COMPARISON.md) |
| 核对主备切换和入口误路由 | 同窗查看写入口实际落点、直连实例角色、复制进度和恢复采样。各引擎的入口探测范围见支持矩阵。 [主备与服务入口](docs/HA_ENTRY.md) |
| 调查应用、数据库和基础设施异常 | 按已接入的 Trace、数据库等待、Linux 指标和 Kubernetes 事件核对故障时序。界面分别标记已核对的调用关系、同期指标和缺采。 [事件调查](docs/INCIDENT_INVESTIGATION.md) |
| 演练备份恢复和交接值班 | 用 pgBackRest 核对备份、WAL 缺口和隔离时间点恢复，记录 RPO、RTO 与签收人。按服务汇总可用性、事件和复盘结论。 [恢复演练](docs/RESTORE_DRILLS.md) · [服务运营](docs/SERVICE_OPERATIONS.md) |

一次常见的排查是从大屏发现实例失联，进入事件查看首次失败的原始采样。服务恢复后，从同一事件打开恢复采样，核对恢复时间并记录交接结论。规则诊断、采集、监控、告警和巡检可在未配置 AI 模型时独立运行。

## 部署方式

DbSphere 使用 Go 后端与内嵌静态前端，部署端无需 Node.js。长期指标、事件证据与采集队列写入专用 PostgreSQL 18 监控库。业务库通过对应引擎的只读账号或观测接口接入。跨网段可在业务侧运行站点采集器，经双向 TLS 向中心汇报，断连时在本地磁盘缓冲。 [监控库与留存](docs/HISTORY_STORAGE.md) · [站点采集](docs/SITE_COLLECTION.md)

| 离线安装包 | 适用环境 | 运行条件 |
| --- | --- | --- |
| 标准容器包 | 快速部署监控和事件工作台 | Docker Engine、Compose v2，内置 PostgreSQL 18 |
| Grafana 增强包 | 需要 Prometheus 指标和 Grafana 专题面板 | Docker Engine、Compose v2，内置 PostgreSQL 18、Prometheus 和 Grafana OSS |
| 原生 systemd 包 | 使用系统服务管理与独立监控库 | Linux systemd、独立可写 PostgreSQL 18 |

正式版提供 Linux amd64 和 arm64 安装包、静态 pgBackRest、SHA-256 清单和 Ed25519 签名。将介质复制到目标机后，核对可信发布公钥与安装包摘要，运行对应架构的安装器，再通过 `/readyz` 确认监控库就绪。 [下载 v5.3.0](https://github.com/cuipengdba/DbSphere/releases/tag/v5.3.0) · [部署与验签](docs/OFFLINE_DEPLOYMENT.md#执行前核对发布签名)

## 企业自托管与 AI

- **多站点和访问控制**。按组织、团队和资产授权，支持 OIDC 单点登录、签名审计和凭据轮换。中心查看各站点的采集覆盖和事件状态，可按引擎及站点设置采集预算。 [企业身份](docs/ENTERPRISE_IDENTITY.md) · [多站点管理](docs/MANAGED_SITES.md)
- **离线订阅**。部署授权绑定部署编号，支持资产与站点容量、续期、扩容和用量导出。试点可按首采、故障恢复、升级回滚和签收记录验收。支持范围按实际合同和环境确认。 [企业自托管交付](docs/ENTERPRISE_SUBSCRIPTION.md) · [客户试点与签收](docs/PILOT_ACCEPTANCE.md)
- **v4.20.0 企业 AI**。可独立授权，支持本地推理或获授权的 HTTPS 网关。组织可指定模型、允许送审的字段、并发队列和用量预算。值班员可预览证据、追问事件、核对引用，并修订或签收复盘。模型不可用、输出无效、授权到期或额度耗尽时回退到规则核查。 [企业 AI 手册](docs/AI_ENTERPRISE.md)

v4.20.0 在真实 PostgreSQL 18.7 故障中验证了本地 Qwen2.5-1.5B-Instruct 的事件审核和证据回链。HTTPS 网关和 SQL、主备、恢复专题使用测试夹具验收。双架构断网安装中，amd64 使用 x86_64 KVM 来宾，arm64 使用 QEMU 用户态模拟。 [正式版验收范围](https://github.com/cuipengdba/DbSphere/releases/tag/v4.20.0)

## 界面预览

以下为隔离验收环境中的实际界面，使用演示数据。

### 指标趋势与日志

从页首大屏按组织、环境或集群筛选资产。进入实例后可放大趋势，或在关联事件中查看同一时段的日志。

| 放大趋势 | 同一事件查看日志 |
| --- | --- |
| 放大后保留当前实例、时间窗和同步游标。 | 已采纳的慢 SQL 与原始记录保留在当前事件中。 |
| [![CPU 与内存趋势放大窗口](docs/images/chart-zoom.png)](docs/images/chart-zoom.png) | [![事件内的同窗日志与原文入口](docs/images/incident-evidence.png)](docs/images/incident-evidence.png) |

### 同一事件的根因与证据

按故障阶段核对数据库、应用和基础设施信号。可从证据时间线打开原始采样或日志，再回到同一个事件记录处置结果。

[![问题事件的全链路证据图](docs/images/evidence-graph.png)](docs/images/evidence-graph.png)

| 事件证据回放 | 容器文件缓存对照 |
| --- | --- |
| 拖动游标核对阶段证据、根因关联和恢复记录。 | 不同容器使用相同刻度和游标，可打开对应时间桶的原始采样。 |
| [![同一事件的回放控制和分层时间轨](docs/images/incident-playback.png)](docs/images/incident-playback.png) | [![文件缓存同尺度并排分析](docs/images/shared-cache-scale.png)](docs/images/shared-cache-scale.png) |

## 支持矩阵

| 纳管数据源 | 兼容版本或模式 | 主要采集与诊断能力 |
| --- | --- | --- |
| PostgreSQL | 14–19 | 连接、事务、锁与等待、WAL、复制、容量及 SQL 统计。 |
| [Amazon RDS for PostgreSQL](docs/MANAGED_POSTGRESQL.md#amazon-rds-与-cloudwatch) | PostgreSQL 18 · v4.17.0 新增 | 只读 TLS、RDS 实例核对、CloudWatch 采样与恢复。真实 PG18 与 AWS API 夹具已验收，云实例待验收。 |
| PostgreSQL 日志持续接入 | v3.15.0 新增 | 按文件代次和确认偏移接收日志。PG18.7 实测 JSON Lines 增量接入、续传和事件内 SQL 复测。 |
| MySQL | 8.4 LTS | InnoDB 缓冲池、事务等待、SQL 指纹及复制通道。 |
| MariaDB | 11.4 LTS · v4.10.0 新增 | 连接、InnoDB、SQL 指纹及两节点异步复制。实测 11.4.14。 |
| [MariaDB 写入口](docs/HA_ENTRY.md#mariadb-114) | MariaDB 11.4 LTS · v4.18.0 新增 | 只读入口探测、实际 `server_id`、可写状态和复制追平。 |
| GreatSQL | 8.0 社区版 · v4.10.0 新增 | 连接、InnoDB、SQL 指纹、MGR 成员状态和角色。实测 8.0.32-27。 |
| [GreatSQL MGR 写入口](docs/MYSQL_FAMILY.md#高可用时间线) | 8.0 社区版 · v5.3.0 新增 | 独立只读连接核对实际组标识、在线状态、角色和写入口。 |
| SQL Server | 2022 自托管单实例 · v4.11.0 新增 | TLS、会话等待与阻塞、事务日志空间和文件 I/O。实测 Developer CU28 `16.0.4325.4`。 |
| [SQL Server Always On](docs/HA_ENTRY.md#sql-server-2022) | SQL Server 2022 · v4.18.0 新增 | 监听器实际后端、可用性组身份、主备角色、同步及重做队列。 |
| [Oracle Database](docs/ORACLE.md) | 19c 自托管 Linux 单实例 · v4.12.0 新增 | TCPS、PDB 身份、事务锁阻塞、永久表空间及文件 I/O。实测 Oracle Autonomous Database Free 的 19c `19.33.0.1.0`。 |
| [OceanBase](docs/OCEANBASE.md) | 社区版 4.3.5 LTS MySQL 模式 · v4.13.0 新增 | 按租户观测请求、慢请求、会话与资源单元，关联采集缺口和同一事件的恢复证据。 |
| [TiDB](docs/TIDB.md) | 8.5 LTS | MySQL 协议接入，采集 SQL 性能、事务等待，以及 PD 与 TiKV 拓扑身份、存储状态及同期指标。 |
| [MongoDB](docs/MONGODB.md) | Community 8.0 | 单节点与副本集观测，采集连接、操作统计、WiredTiger 缓存、选举及副本应用进度。 |
| [ClickHouse](docs/ANALYTICS_ENGINES.md#clickhouse-268) | 26.8 LTS · v4.16.0 新增 | 单节点和双副本采集，覆盖查询日志、片段、合并、磁盘与复制队列。 |
| [Apache Doris](docs/ANALYTICS_ENGINES.md#apache-doris-3x) | 3.x · v4.16.0 新增 | FE 查询与连接指标、BE 存储容量及节点可达性。 |
| [GBase 8a MPP Cluster](docs/GBASE.md) | V9.5.3 · v4.19.0 接入候选 | 计算节点、可见会话及分片数据量，待授权实库验收。 |
| MySQL 日志持续接入 | 8.4 LTS · v3.15.0 新增 | MySQL 8.4.13 实测 FILE 慢日志增量接入、轮转和原事件回链。 |
| MySQL 写入口只读探测 | 8.4 LTS · v3.16.0 新增 | MySQL 8.4.13 双节点实测入口后端 UUID、只读副本误路由、复制追平与原事件恢复。 |
| 数据库变更治理 | v4.5.0 · PostgreSQL、MySQL 8.4 | 变更窗口、独立审批、ITSM 回执及原事件复核。 |
| [备份恢复演练](docs/RESTORE_DRILLS.md) | v4.6.0 · pgBackRest 2.60.1、PostgreSQL 18 | 全量与差异备份、WAL 缺口、隔离时间点恢复和 RPO/RTO 签收。 |
| [服务报告与事件复盘](docs/SERVICE_OPERATIONS.md) | v4.7.0 · 独立 PG18 监控库 | 按客户、服务与资产组统计可用性，核对缺采、维护和恢复样本。支持报告签收、告警路由和人工复核的 AI 草稿。 |
| 事件内 SQL 性能对比 | v4.3.0 · PostgreSQL、MySQL 8.4 | 同指纹双窗口、执行计划差异、慢日志分布、原始证据和复测。 |
| 瀚高数据库 | 安全版 4.5.9，兼容内核 12.7 | 产品识别、会话等待及 SQL 指纹。 |
| 达梦数据库 | DM8 | 会话与事务锁、归档及 Data Watch 主备状态。 |
| 金仓 KingbaseES | V9，PostgreSQL 兼容模式 | 会话等待、SQL 指纹、归档及流复制状态。 |
| 金仓 KingbaseES | `V009R002C016B0006` 单节点 · v4.0.0 新增实测 | PostgreSQL 兼容模式，首采、认证修正、原资产复检及原始样本回查。 |
| openGauss | 7.0.0 `2397a86f`，Linux 单实例 · v4.4.0 新增 | 只读会话、锁等待和容量，支持权限复检和同一事件恢复。 |
| Redis OSS | 6.2 · v3.11.0 新增 | OPS、内存、命中与淘汰、慢命令及 Cluster 槽位。Redis 6.2.24 已验收单节点和三主节点 Cluster。 |
| Redis OSS | 7.2、8.4 | 单节点、主从、Sentinel 和 Cluster 指标，按 ACL 权限读取。 |
| 站点采集 | v4.2.0 · PostgreSQL 18.7、MySQL 8.4.13、Redis 6.2.24 | 跨网段只读采集、双向 TLS、磁盘缓冲及原事件恢复回查。 |
| 多站点汇总 | v4.8.0 · 独立 PG18 监控库 · 双向 TLS | 中心查看各站点的采样覆盖、事件和签收数量，按组织委派运维，核对分批升级与回退。 [多站点手册](docs/MANAGED_SITES.md) |
| etcd | 3.5、3.6 | 成员、Raft、WAL 与后端提交指标，可与 API Server 指标同窗对照。 |
| Linux 与 Docker | Linux 主机、Docker 容器 | 主机 CPU、内存、磁盘与网络，以及容器 I/O 和文件缓存。 |
| Kubernetes | 只读 API 与指标源 | Pod、Node、PVC、事件及容器资源观测，已验收的环境见详细矩阵。 |

各项能力取决于数据源版本、部署拓扑和采集权限。长期监控数据保存在独立 PostgreSQL 18。新增数据源、兼容版本或接入模式随正式版单独列项，记录首次支持版本和实测范围。权限要求和接入方式见[详细支持与验收矩阵](docs/SUPPORT_MATRIX.md)。

## 文档与反馈

- **首次使用**　[快速开始](docs/QUICK_START.md) · [离线部署与升级](docs/OFFLINE_DEPLOYMENT.md) · [详细支持与验收矩阵](docs/SUPPORT_MATRIX.md)
- **运行与排查**　[监控工作台](docs/MONITORING_WORKSPACE.md) · [事件调查](docs/INCIDENT_INVESTIGATION.md) · [日志分析](docs/LOG_ANALYSIS.md) · [容器存储](docs/CONTAINER_STORAGE.md) · [风险基线](docs/RISK_FORECAST.md)
- **集成与运营**　[采集调度](docs/COLLECTOR_RUNTIME.md) · [变更治理](docs/CHANGE_GOVERNANCE.md) · [运维系统集成](docs/OPERATIONS_INTEGRATION.md) · [模型接入](docs/AI_INTEGRATION.md)
- **版本与计划**　[GitHub Releases](https://github.com/cuipengdba/DbSphere/releases) · [4.x 路线图](docs/ROADMAP_V4.0_V4.20.md)

DbSphere 采用 Apache License 2.0。反馈故障时可附平台版本、目标引擎版本、部署拓扑与脱敏后的采集或事件信息。 [许可证](LICENSE) · [问题反馈](https://github.com/cuipengdba/DbSphere/issues)
