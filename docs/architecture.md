# 座舱服务设计说明

## 1. 模块分层

```
fixtures（车型能力 + 行程资料，纯数据）
   │ loadVehicle / createService
   ▼
src/capabilities.mjs      能力描述符校验与可及范围查询（策略唯一的车型知识来源）
src/occupancy.mjs         座席占用、凭据鉴权、访客、换位、临时离席/回座
src/lock-manager.mjs      通道锁：独占持有、接续预留、FIFO 等待、显式队头提升
src/policy.mjs            同乘范围与同意策略、替代方案计算（纯函数）
src/controller.mjs        DeviceFleet：控制器应用 vs 真实 App 播放回报、boot 代际、重启对账
src/event-log.mjs         双轨日志：原始设备帧（去重）+ 域事件（决策）
src/simulator.mjs         本地座席/蓝牙/控制器模拟器，产出与采集文件同构的帧封装
src/cabin-service.mjs     门面服务：编排上述模块，对外提供申请三态与审计视图
src/http-server.mjs       本地 HTTP 适配
```

依赖方向单向指向 `cabin-service`；策略与锁模块不认识任何具体车型。

## 2. 状态模型

### 2.1 申请（Request）生命周期

| lifecycle | 含义 |
| --- | --- |
| `PENDING` | 已登记但未生效：独占通道排队、设备故障或等待重启对账 |
| `UNCONFIRMED` | 控制器已应用（`controllerState=APPLIED`），但真实播放位置未确认或回报与路由不符 |
| `PLAYING_CONFIRMED` | App 回报实际通道与路由一致，播放位置确认 |
| `DENIED` / `CANCELLED` | 终态；拒绝体带 `code` 与可替代方案 |

控制器状态与播放状态刻意分离：设备接受路由 ≠ App 真的在那里播放。

### 2.2 会话（Session）状态

`starting → active → (suspended | continuation-reserved | reconciling | position-unconfirmed | terminated)`

- `continuation-reserved`：临时下车/换位/导航让渡后的接续资料，带 TTL 与可回座席。
- `reconciling → active-unconfirmed`：设备重启重对账后，必须等 App 再次回报才能确认。
- 访客会话在离席时直接 `terminated`，不产生接续资料。

### 2.3 通道锁

- 显示区与输出都抽象为通道；`exclusive:true` 的通道同一时刻只有一个持有者。
- 非独占通道（如前排高音）允许混音并存，不进等待队列。
- 持有者、接续预留、等待队列三者互斥/共存规则集中在 `LockManager`。
- 释放通道只让队头“可被提升”，是否提升由服务层重新核验占用与同意后显式执行——锁管理器自己不切换任何应用，杜绝“通道空了自动扩音”。

## 3. 身份与同乘同意

- 鉴权输入为 `{seatId, credential, personId?, visitor?}`；绑定乘员的 `boundSeat` 必须与入座席一致，换座走显式 `swapSeats`。
- `OccupancyRegistry` 只认真实占用；蓝牙帧进入 `EventLog` 但不触碰占用表。
- 同意按“当前占用者”核对：新入座或换位后，共享通道上的会话立即重评，缺同意即挂起。
- 导航等 `protectedKinds` 豁免同意重评，保证行程服务不被打断。
- 私人内容在 `zone` 范围显示区上，仅当该区域没有其他同乘者时才允许；`cabin` 范围通道一律拒绝私人内容。

## 4. 设备帧管线

```
传输封装(deliveryId, receivedAtMs, frame)
   │ EventLog.recordFrame：source|boot|seq 去重
   ▼
frame handler（seat-*/still-paired/bt-reconnect/output-restart/guidance/route/app-report）
   │ 域动作（占用、锁、控制器）
   ▼
域事件（含 sourceFrame 反查键）
```

- 重传帧保留不同 `deliveryId`，审计中标记 `duplicate`，处理只发生一次。
- `observedAtMs`（来源观测）与 `receivedAtMs`（站点接收）分别入轨，乱序帧按接收顺序处理但保留原始时刻，迟到蓝牙帧不回溯占用。
- `controller-restart` 携带的 `knownApplied` 与服务端持久化会话路由对账，差异全部入事件日志。

## 5. 导航保护与禁止自动扩音

1. 导航请求来自 `guidance-request` 帧，候选输出与时限由导航端发布。
2. 通道选择优先取非独占候选（前排高音），可与后排私人音频并存。
3. 独占候选被占且无空闲候选时，`preemptForNavigation` 挂起非保护会话、释放通道，被抢占者仅保留无锁接续资料。
4. 导航结束/任何通道释放都不会把会话迁移到 `shared-audio`；恢复必须由乘员回座或新申请驱动。

## 6. 新增车型的步骤

1. 在 `fixtures/vehicles/` 新增描述符：`devices/seats/displays/outputs/routing`，引用必须闭合，私人输出必须声明独占。
2. 在 `fixtures/trips/` 新增行程，`vehicleModel/layoutId` 与车型一致，登记乘员凭据与访客凭证。
3. `validateVehicle` 会校验结构；无需改动 `src/` 任何代码。
4. 可用 `bin/server.mjs --vehicle <file> --trip <file>` 直接挂载。

## 7. 审计可追溯性

`GET /audit` 汇总：当前占用、全部申请（含拒绝码与替代方案）、会话状态、接续资料、通道锁、设备 `knownApplied` 与 App 回报、合并后的帧/域事件轨迹。调度员据此可分别回答：

- 哪些配置由谁请求（`requestId/requesterKey/seatId`）；
- 哪些设备确已应用（`devices[].knownApplied` 与 `boot`）；
- 哪些内容实际播放确认（`playbackConfirmed/lastPlaybackReport`）；
- 重新入座后哪些能接着使用（`/seats/resumable` 与 `continuations`）。
