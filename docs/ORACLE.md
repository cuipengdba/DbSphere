# Oracle Database 19c 自托管单实例纳管

在「资产与实例 → 纳管实例」选择 Oracle Database 19c，填写证书匹配的主机名、TCPS 监听端口、目标容器的 Oracle 服务名称和专用登录。表单默认端口为 `2484`。用各 PDB 的服务和登录分别建立资产，可在资产页核对数据库、实例、容器名和容器 ID。

DbSphere 校验服务端证书链和主机名。使用私有 CA 时，在 Compose 或 systemd 环境文件配置 `DBSPHERE_ORACLE_CA_PEM_BASE64`，值为 PEM CA 链的单行 Base64 编码。实例监听需允许直接建立 TCPS 会话。该接入模式要求 TLS 1.2 或更高版本和单一端点。证书需包含与资产主机名匹配的 SAN。使用容器时，以实际 TCPS 监听与端口映射为准。

在目标容器中为专用监控用户配置下列只读授权。DbSphere 在只读事务中执行固定查询，采样记录会话实际连接的容器和可见范围。

```sql
GRANT CREATE SESSION TO dbsphere_monitor;
GRANT SELECT ON SYS.V_$SESSION TO dbsphere_monitor;
GRANT SELECT ON SYS.DBA_TABLESPACE_USAGE_METRICS TO dbsphere_monitor;
GRANT SELECT ON SYS.DBA_TABLESPACES TO dbsphere_monitor;
GRANT SELECT ON SYS.V_$FILESTAT TO dbsphere_monitor;
```

| 采样来源 | 显示内容 |
| --- | --- |
| `SYS_CONTEXT`、`PRODUCT_COMPONENT_VERSION` | 数据库和实例身份、容器、连接服务与 19c 完整版本 |
| `V$SESSION` | 当前容器的会话和等待统计、采样瞬间已报告的事务锁阻塞 |
| `DBA_TABLESPACE_USAGE_METRICS`、`DBA_TABLESPACES` | 永久表空间的使用率与块计数，容量口径包含 Oracle 视图报告的自动扩展上限 |
| `V$FILESTAT` | 当前容器可读的文件级累计 I/O 次数和块数 |

发现事务锁阻塞后，可在「Oracle 专项诊断」进入事件并查看触发及恢复样本。容量规则在所读表空间中出现至少 `90%` 的使用率时触发，可见范围完整且最高使用率回到 `85%` 或以下时解除。权限收回时在资产页标记相关视图缺口，恢复授权后在原资产复检。规则诊断可独立运行，启用 AI 时证据助手可引用对应的阻塞计数和容量读数。

实库验收范围以发布版支持矩阵为准。实时采样使用本页列出的基础视图。[Oracle 19c 许可说明](https://docs.oracle.com/en/database/oracle/oracle-database/19/dblic/Licensing-Information.html)
