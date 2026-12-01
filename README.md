# DbSphere

**全域数据库智能运维管理平台**

[![当前正式版 v4.20.0](https://img.shields.io/github/v/release/cuipengdba/DbSphere?label=%E5%BD%93%E5%89%8D%E7%89%88%E6%9C%AC&color=238636&style=flat-square)](https://github.com/cuipengdba/DbSphere/releases/latest) [![Apache License 2.0](https://img.shields.io/badge/License-Apache--2.0-4C778A?style=flat-square)](LICENSE)

DbSphere 是面向数据库、缓存和 Kubernetes 控制面的开源运维工作台。在浏览器中查看各引擎和 Linux 指标，从异常图表进入问题事件，沿同一个事件 ID 查到根因候选、原始证据和恢复记录。

**[快速开始](docs/QUICK_START.md)** · [下载 v4.20.0 一键离线包](https://github.com/cuipengdba/DbSphere/releases/tag/v4.20.0) · [部署手册](docs/OFFLINE_DEPLOYMENT.md) · [支持矩阵](#支持矩阵) · [企业 AI](docs/AI_ENTERPRISE.md) · [试点验收](docs/PILOT_ACCEPTANCE.md) · [企业自托管](docs/ENTERPRISE_SUBSCRIPTION.md) · [版本说明](docs/RELEASE_NOTES_V4.20.0.md) · [4.x 路线图](docs/ROADMAP_V4.0_V4.20.md)

## 支持矩阵

| 纳管数据源 | 兼容版本或模式 | 主要采集与诊断能力 |
| --- | --- | --- |
| PostgreSQL | 14–19 | 连接、事务、锁与等待、WAL、复制、容量及 SQL 统计。 |
| [Amazon RDS for PostgreSQL](docs/MANAGED_POSTGRESQL.md#amazon-rds-与-cloudwatch) | PostgreSQL 18 · v4.17.0 新增 | 只读 TLS、RDS 实例核对、CloudWatch 采样与恢复。验收范围见支持矩阵。 |
| PostgreSQL 日志持续接入 | v3.15.0 新增 | 按文件代次和确认偏移接收日志。PG18.7 实测 JSON Lines 增量接入、续传和事件内 SQL 复测。 |
| MySQL | 8.4 LTS | InnoDB 缓冲池、事务等待、SQL 指纹及复制通道。 |
| MariaDB | 11.4 LTS · v4.10.0 新增 | 连接、InnoDB、SQL 指纹及两节点异步复制。实测 11.4.14。 |
| [MariaDB 写入口](docs/HA_ENTRY.md#mariadb-114) | MariaDB 11.4 LTS · v4.18.0 新增 | 只读入口探测、实际 `server_id`、可写状态和复制追平。 |
| GreatSQL | 8.0 社区版 · v4.10.0 新增 | 连接、InnoDB、SQL 指纹、MGR 成员状态和角色。实测 8.0.32-27。 |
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

v4.9.0 提供企业自托管的离线授权、续期和容量核对，以及三类离线应用包的发布签名。 [v4.9.0 版本说明](docs/RELEASE_NOTES_V4.9.0.md)

## 界面预览

以下为隔离验收环境中的实际界面，使用演示数据。

### 资产监控大屏

按组织、环境或集群查看各引擎的采集覆盖、实例健康和优先事件。切换资产后可放大对应引擎的趋势图。点击图片可看原尺寸。

[![资产监控大屏和多指标趋势](docs/images/wallboard.png)](docs/images/wallboard.png)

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

## 功能说明

| 领域 | 功能 |
| --- | --- |
| 资产纳管 | 按支持矩阵接入数据源。批量接入后可以保存首采结果、查看原始证据并复检原资产。 |
| 监控工作台 | 从集群下钻到实例、数据库和 SQL。对照连接、事务、等待、锁、WAL、复制、检查点和容量，支持同窗多实例对比、短时等待采样、历史阻塞树回放和原始样本。 |
| 引擎专项诊断 | 在 MySQL、Redis 和 etcd 的时间窗中选择采样，对照引擎指标、权限缺口、原事件及恢复证据。 |
| 监控大屏 | 按引擎查看资产数、影响范围、近期采样、缺采、失败和端点失联。趋势图随资产引擎切换，支持放大、同步游标、固定时段、历史基线和原始采样。个人和团队值班视图可跨浏览器恢复。 |
| 基础设施 | 监控 Linux 主机、Docker 容器和 Kubernetes Pod、Node、PVC 与事件。可从事件核对同窗身份、设备映射、采集覆盖和重启记录，并排比较容器 I/O 与 `active_file`、`inactive_file`。 |
| SQL 与对象 | 分析 Top SQL 指纹、锁链、慢日志和执行计划，核对对象大小、死元组、冻结、Vacuum、Analyze、分区与索引状态。 |
| 主备与服务入口 | 按时间对照数据库直连角色、入口实际落点、控制面状态与复制进度。查看 PostgreSQL、MySQL、达梦 Data Watch 和金仓流复制的采样与同一事件证据。 |
| 事件与根因 | 以同一个事件 ID 查看应用对 Redis 和数据库的调用、PG 等待会话、Kubernetes API Server 与 etcd 同窗指标，以及 Linux、容器、PVC 和原始日志证据。按服务、引擎与实例筛选，可分派、确认接班、验证恢复并导出复盘。 |
| 日志分析 | 导入 PostgreSQL、瀚高、金仓 V9、达梦 DM8 和 MySQL 慢日志。支持项目和批次、断点续传、应用负载矩阵、延迟分布、原文回链、跨批次对比、调优复测、Zstd 归档及保留策略。 |
| 告警、巡检与变更 | 提供规则阈值、维护静默、Webhook 和邮件投递。支持 PostgreSQL、达梦、金仓、Redis 和 etcd 的业务时段风险基线、影子预警和历史回测，以及巡检、变更时间线和 Markdown／HTML 报告。 |
| 权限与作业 | 按组织、项目团队和资产划分访问权限，支持本地账号、OIDC、凭据轮换和签名审计。受控采样、巡检或已配置作业支持预演、独立审批和结果回写。 |
| 增强可观测性 | 增强包内置 Prometheus 与 Grafana OSS，提供环境、PostgreSQL 集群、等待、SQL、复制、Linux、Kubernetes 及各引擎专题。平台管理员在 DbSphere 内打开面板，沿用当前资产和时段。 |
| 采集健康 | 按引擎查看覆盖、权限缺口、退避、隔离、排队时延、目标查询与 PG18 写入耗时。两个或更多采集副本可通过 PostgreSQL 18 共用调度与租约。 |
| 可选 AI | 在系统状态中配置和测试模型、设置预算及超时。提交前可预览同事件证据和填写追问。模型停用时仍可使用采集、告警、巡检和规则根因分析。 |
| 存储与交付 | Go 后端内嵌静态前端，独立 PostgreSQL 18 保存长期指标、证据和采集队列。支持指标分层留存、监控库备份、平台副本及共享采集租约。提供 Linux amd64／arm64 标准和增强一键离线包、静态程序和 systemd 安装包。 |

有数据源和权限时才显示对应信号。缺采和证据不足会显示在页面中，便于继续核对。[查看数据库与部署支持范围](docs/SUPPORT_MATRIX.md)

## 使用手册

- [从安装到首次采集](docs/QUICK_START.md) · [离线部署与升级](docs/OFFLINE_DEPLOYMENT.md)
- [监控工作台](docs/MONITORING_WORKSPACE.md) · [事件调查](docs/INCIDENT_INVESTIGATION.md) · [日志分析](docs/LOG_ANALYSIS.md)
- [SQL 性能对比与复测](docs/SQL_PERFORMANCE_COMPARISON.md) · [SQL 性能诊断报告模板](docs/SQL_PERFORMANCE_REPORT_TEMPLATE.md)
- [Linux 与容器存储](docs/CONTAINER_STORAGE.md) · [Kubernetes 接入](docs/OFFLINE_DEPLOYMENT.md#kubernetes-接入) · [托管 PostgreSQL](docs/MANAGED_POSTGRESQL.md) · [达梦 DM8](docs/DM8.md) · [金仓 V9](docs/KINGBASE.md) · [Redis](docs/REDIS.md) · [etcd 控制面](docs/ETCD.md)
- [长期指标留存](docs/HISTORY_STORAGE.md) · [运维系统接口](docs/OPERATIONS_INTEGRATION.md) · [事件证据助手](docs/AI_EVIDENCE_REVIEW.md)

DbSphere 是独立开发的开源项目，采用 [Apache License 2.0](LICENSE)。欢迎提交 [问题反馈](https://github.com/cuipengdba/DbSphere/issues)。
