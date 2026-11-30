# MongoDB Community 8.0 接入

在资产页选择「MongoDB 8.0」，填写要监控的 `mongod` 主机和端口，默认端口为 27017。数据库字段填写监控账号的认证库，通常为 `admin`。每个资产持有一个直接连接地址。监控副本集时可在不同成员分别登记资产，成员报告以该采样节点的观测为准。

## 授权和 TLS

由数据库管理员在认证库建立专用 SCRAM 密码账号，并授予 `admin` 库中的 `clusterMonitor` 角色。该角色允许读取 `serverStatus`、`replSetGetStatus` 和 `replSetGetConfig`。使用自定义角色时，按这些命令分别核对集群资源上的权限。

生产环境选择要求 TLS。将签发该地址服务证书的 CA 加入 DbSphere 的系统信任库，或通过 `DBSPHERE_MONGODB_CA_FILE` 提供一份 PEM 格式的 CA 文件。证书 SAN 需覆盖资产地址。启用 TLS 时，采集驱动同时校验证书链和主机名。

## 观测和事件

| 视图 | 数据来源和口径 |
| --- | --- |
| 实例状态 | `hello` 和 `buildInfo` 提供角色和版本，`serverStatus` 提供连接、累计操作数和 WiredTiger 缓存。 |
| 副本集状态 | `replSetGetStatus` 提供当前观测成员、任期、心跳与应用时间。配置的副本集 ID 用于核对事件与恢复属于同一集群。 |
| 应用落后 | 以同一观测中的主节点与健康从节点应用时间计算。任一可观测从节点落后达到 15 秒触发。各数据成员的观测齐全、从节点落后均不超过 5 秒时确认追平。 |
| 选举与连接 | 主节点在有效成员观测中不可见，或同一副本集的主节点变化时生成事件。注册节点自身断连时显示采集错误，连接恢复后可继续观测。 |

首次采集单节点时，副本集状态显示为不适用。副本集命令缺权、成员不可达或应用时间缺失时，页面标明缺采。没有完整的有效后续证据时，落后事件保持待确认。沿事件时间线可以打开原始采样并返回原事件。规则诊断支持未配置 AI 模型的环境。

[MongoDB 权限动作](https://www.mongodb.com/docs/v8.0/reference/privilege-actions/) · [服务器状态](https://www.mongodb.com/docs/v8.0/reference/command/serverstatus/) · [副本集状态](https://www.mongodb.com/docs/v8.0/reference/command/replsetgetstatus/)
