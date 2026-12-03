# 多乘员座舱的共享设备交付

本地可演练的座舱共享资源服务：在同一辆家庭车/接驳车中协调前排导航播报、后排投屏、私人耳机与访客换座。
纯 Node.js（>=22）、零第三方依赖，使用 ESM 与 `node:test`。

## 设计底线

- **身份不来自最后连接的手机**：乘员以“座席 + 行程凭据”确认身份；蓝牙 `still-paired`/`bt-reconnect` 帧只登记，不改变座席占用。
- **车型只通过数据进入项目**：策略引擎只读取车型能力描述符（座席、显示区、输出通道、设备、路由规则）。新增车型只加一个 JSON 文件与一个行程文件。
- **App 三态**：申请成功也区分 `APPLIED`（控制器已应用）、`PENDING`（待生效：排队/设备不可用）、`UNCONFIRMED`（已应用但真实播放位置未确认），App 回报一致后才是 `PLAYING_CONFIRMED`。
- **导航是受保护行程服务**：优先使用非独占前排高音与后排并存；需要让渡时挂起对方并保留接续资料，导航期间不被同乘同意变化打断。
- **私人内容不越界**：只能出现在请求者实际占用席可及的设备上；全车共享通道禁止承载私人节目；通道腾出也不会自动切到全车扬声器。
- **独占仲裁**：显示区与输出统一为通道锁，FIFO 排队、显式队头提升；已确认的跨座接续预留与新申请不能同时拿到同一独占输出。

## 目录

| 路径 | 作用 |
| --- | --- |
| `fixtures/vehicles/*.json` | 车型能力描述符（family-suv R3 / shuttle-van R4 / mini-ev-coupe R5） |
| `fixtures/trips/*.json` | 行程、乘员凭据、访客凭证与初始同乘同意 |
| `fixtures/capture.ndjson` | 采集原件：传输封装、乱序与重传帧 |
| `src/` | 服务核心：能力、占用、锁、策略、控制器、事件日志、模拟器、HTTP |
| `bin/server.mjs` | 本地 HTTP 服务入口 |
| `demo/` | 三个可运行的中文演练脚本 |
| `test/` | 40 个自动化测试（身份、仲裁、策略、生命周期、帧、能力、HTTP） |
| `tools/` | 采集资料检视工具 |

## 快速开始

```bash
npm test                 # 全量自动化测试
npm run demo             # 家庭 SUV 主场景（10 个场景）
npm run demo:shuttle     # 接驳车能力差异场景
npm run demo:replay      # 回放 fixtures/capture.ndjson 的乱序/重传帧
npm start                # HTTP 服务，默认 127.0.0.1:8137
```

启动后常用接口：

```bash
curl -s http://127.0.0.1:8137/capabilities
curl -s -X POST http://127.0.0.1:8137/seats/join -H 'content-type: application/json' \
  -d '{"seatId":"rear-left","personId":"guest-l","credential":"trip:trip-39:seat:rear-left:person:guest-l"}'
curl -s -X POST http://127.0.0.1:8137/requests -H 'content-type: application/json' \
  -d '{"kind":"audio","contentScope":"private","seatId":"rear-left","personId":"guest-l","credential":"...","channelIds":["headphone-l"]}'
curl -s http://127.0.0.1:8137/audit      # 谁请求/谁应用/谁确认/哪些可接续
```

## 关键规则速查

- 申请被拒时 HTTP 返回 `422`，体内含结构化 `error.code`（如 `scope-denied`、`out-of-reach`、`consent-missing`、`exclusive-busy`）与可替代方案。
- 替代方案显式区分：改到私人输出（`private-output`）、保留接续位置排队（`wait`）、改用其他区域（`other-zone`），且只列当前车型真实可及的通道。
- 临时下车释放物理通道并登记接续预留（带 TTL）；回座经凭据核验后从真实播放位置恢复，播放确认状态归零等待 App 再回报。
- 设备重启按 `boot` 代际识别，`knownApplied` 清空后由服务端持久化路由重新对账；重新应用不等于实际播放。
- 原始帧按 `source/boot/seq` 去重，重传可换 `deliveryId` 但只生效一次；`observedAtMs` 与 `receivedAtMs` 分离，迟到帧不回溯改变当前状态。

字段与采集帧约定见 [采集资料](docs/capture.md)，架构决策见 [服务设计](docs/architecture.md)。
