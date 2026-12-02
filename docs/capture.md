# 采集资料

座席阵列一批扫描的变动可共享时间戳。initialGroupConsent 是首批乘员在座时的共享输出同意。座席组合改变后，私人内容只有在当前乘员同意、并且输出在其当前座席可及范围内时才可接续，历史路由保留原时点。导航的时限与候选输出由导航端发布，实际路由需控制器回报。

每行一个传输封装。 `deliveryId` 标识投递，`receivedAtMs` 是站点接收时刻。原始 `frame` 由 `source`、`boot` 与 `seq` 标识，重传可换投递编号而保留原帧。`observedAtMs` 是来源已知或估计的观察时刻，设备载荷若包含原始 tick 或范围，应以该设备规约解释。两种时间都是场景基准之后的毫秒。区间采用左闭右开，null 代表未报告或尚无终点。

| 消息 | 载荷示例字段 |
| --- | --- |
| `controller-restart` | `knownApplied` |
| `guidance-request` | `deadlineMs`、`outputs` |
| `output-ready` | `device`、`exclusive`、`seat` |
| `route-applied` | `offsetMs`、`output`、`request`、`seat`、`session` |
| `seat-move` | `from`、`passenger`、`to`、`trip` |
| `still-paired` | `oldSeat`、`session` |
