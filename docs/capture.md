# 采集资料

座席阵列一批扫描的变动可共享时间戳。只有当前乘员确认的私人输出且在其当前座席可及范围内，才允许接续私人内容。历史路由事实保留原时点。导航请求的时限与可用输出由导航端发布，控制器实际路由需由回报确认。

每行一个传输封装。 `deliveryId` 标识投递，`receivedAtMs` 是站点接收时刻。原始 `frame` 由 `source`、`boot` 与 `seq` 标识，重传可换投递编号而保留原帧。`observedAtMs` 是来源已知或估计的观察时刻，设备载荷若包含原始 tick 或范围，应以该设备规约解释。两种时间都是场景基准之后的毫秒。区间采用左闭右开，null 代表未报告或尚无终点。

| 消息 | 载荷示例字段 |
| --- | --- |
| `controller-restart` | `knownApplied` |
| `guidance-request` | `deadlineMs`、`outputs` |
| `output-ready` | `device`、`exclusive`、`seat` |
| `route-applied` | `offsetMs`、`output`、`request`、`seat`、`session` |
| `seat-move` | `from`、`passenger`、`to`、`trip` |
| `still-paired` | `oldSeat`、`session` |
