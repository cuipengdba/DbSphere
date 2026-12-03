# DbSphere v5.0.0 服务目录与 SLO

- 在「服务报告」内按组织维护应用服务、负责人、数据库、缓存和 Kubernetes 工作负载资产。
- 为服务设置可用性、采样覆盖、事件确认和恢复目标。报告按资产时长扣除维护窗口，展示故障预算和缺采影响。
- 从报告进入触发、恢复等原始采样，并返回原事件。保存快照后可签收、导出，快照保留当时的成员和目标。
- 可继续按原有标签生成报告，规则报告无需模型。 [操作手册](SERVICE_OPERATIONS.md) · [支持矩阵](SUPPORT_MATRIX.md)

从 v4.20.0 升级时，先备份独立 PostgreSQL 18 监控库。首次启动应用迁移版本 83，创建服务目录与成员关系。按维护窗口完成迁移后，核对原有服务报告及签收状态，再新增目录记录。 [升级与离线部署](OFFLINE_DEPLOYMENT.md)

发行介质包括 amd64 和 arm64 标准容器包、Grafana 增强包、原生 systemd 包和静态 pgBackRest。 [GitHub 发行版](https://github.com/cuipengdba/DbSphere/releases/tag/v5.0.0) · [Gitee 发行版](https://gitee.com/dbaer/dbsphere/releases/tag/v5.0.0)
