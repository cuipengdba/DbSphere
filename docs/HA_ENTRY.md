# 跨引擎主备与写入口观测

直连资产与应用入口使用同一监控账号。资产页中的「配置只读入口探测」接受应用实际使用的主机和端口。勾选「要求入口与资产直连命中同一后端」适合绑定固定主节点的场景。入口随主备角色转移时，可保留对可写角色的核对。保存后重新采集，在「代理与访问入口」查看实际后端和身份。

## MariaDB 11.4

主库和副本分别配置唯一且非零的 `server_id`。使用专用监控账号，授予既有的 `PROCESS`、`REPLICA MONITOR` 和查询摘要权限。写入口探测读取 `server_id`、主机、端口和全局只读标记，并验证监控会话只读。主备时间线显示通道状态和超过配置延迟的秒数。 [MariaDB 采集权限](MYSQL_FAMILY.md)

## SQL Server 2022

选择可用性组内的目标数据库，填写节点的 TLS 地址及监听器地址。证书应覆盖各连接名。监控账号在参与副本具有数据库访问权限及 `VIEW SERVER PERFORMANCE STATE`。采集端通过 `SERVERPROPERTY`、`sys.fn_hadr_is_primary_replica` 和 Always On 动态管理视图获取后端、主备角色与同步状态。主副本可见远端副本状态，备副本侧以本机读数为准。 [SQL Server 接入](SQL_SERVER.md) · [Always On 副本视图](https://learn.microsoft.com/sql/relational-databases/system-dynamic-management-views/sys-dm-hadr-availability-replica-states-transact-sql)

SQL Server 可用性组事件记录暂停、不健康或达到阈值的重做队列。恢复采样检查同一组和触发副本的健康、同步和重做队列。

在每个参与副本上给监控登录授予目标可用性组的定义查看权限。这样，已有 `VIEW SERVER PERFORMANCE STATE` 的登录可以读取该组及其副本的目录元数据。将示例名称替换为实际可用性组和监控登录。

```sql
USE master;
GRANT VIEW DEFINITION ON AVAILABILITY GROUP::[目标可用性组] TO [dbsphere_monitor];
GO
```

## 切换演练

在隔离环境记录入口指向主节点的基线。分别核对误连备节点、复制暂停后追平和主备角色切换。事件页的主备时间线显示观测窗口与已关联原始证据的样本数。打开触发或恢复的采样后可返回同一事件，采集缺口保留在时间线上。
