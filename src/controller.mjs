import { CabinError, DenialReason } from './errors.mjs';

/**
 * 硬件控制器模拟。关键区分：
 * - controllerApplied：控制器接受并执行了路由（设备侧状态）；
 * - playbackConfirmed：真实 App 回报实际播放位置（可能滞后、失败或与预期不符）。
 * 设备重启按 boot 代际识别，重启后 knownApplied 清空，等待服务端重新对账。
 */
export class DeviceFleet {
  #vehicle;
  #clock;
  #devices = new Map();
  #failNext = new Map();

  constructor(vehicle, clock) {
    this.#vehicle = vehicle;
    this.#clock = clock;
    for (const device of vehicle.devices) {
      this.#devices.set(device.id, {
        id: device.id,
        frameSource: device.frameSource,
        boot: 1,
        online: true,
        restartedAtMs: null,
        knownApplied: new Map(),
        appReports: new Map()
      });
    }
  }

  get devices() {
    return [...this.#devices.values()].map(device => ({
      id: device.id,
      frameSource: device.frameSource,
      boot: device.boot,
      online: device.online,
      restartedAtMs: device.restartedAtMs,
      knownApplied: [...device.knownApplied.values()],
      appReports: [...device.appReports.values()]
    }));
  }

  deviceOfChannel(channelId) {
    const output = this.#vehicle.outputs.find(item => item.id === channelId);
    if (output) return output.device;
    const display = this.#vehicle.displays.find(item => item.id === channelId);
    if (display) return display.device;
    throw new CabinError(DenialReason.OUT_OF_REACH, `通道 ${channelId} 不属于任何设备`);
  }

  /** 测试/演练用：让某个设备下一次 apply 失败或回报超时。 */
  armFault(deviceId, fault) {
    this.#failNext.set(deviceId, fault);
  }

  apply({ channelId, sessionId, requestId, seatId, offsetMs = 0, mode }) {
    const deviceId = this.deviceOfChannel(channelId);
    const device = this.#devices.get(deviceId);
    if (!device.online) {
      return this.#failResult(device, channelId, sessionId, requestId, 'device-unavailable');
    }
    const fault = this.#failNext.get(deviceId);
    if (fault === 'apply-reject') {
      this.#failNext.delete(deviceId);
      return this.#failResult(device, channelId, sessionId, requestId, 'controller-rejected');
    }
    const applied = {
      channelId,
      sessionId,
      requestId,
      seatId,
      offsetMs,
      mode,
      appliedAtMs: this.#clock.now(),
      boot: device.boot,
      deviceId
    };
    device.knownApplied.set(sessionId, applied);
    if (fault === 'no-app-report') {
      this.#failNext.delete(deviceId);
      // 控制器已应用，但真实 App 永不回报——播放位置保持未确认
    }
    return { ok: true, applied };
  }

  remove({ channelId, sessionId }) {
    const deviceId = this.deviceOfChannel(channelId);
    const device = this.#devices.get(deviceId);
    const previous = device.knownApplied.get(sessionId) ?? null;
    device.knownApplied.delete(sessionId);
    device.appReports.delete(sessionId);
    return { ok: true, removed: previous };
  }

  /** 真实 App 回报：实际输出与路由一致才确认播放位置。 */
  reportPlayback({ sessionId, actualChannelId, status, positionMs }) {
    let target = null;
    for (const device of this.#devices.values()) {
      if (device.knownApplied.has(sessionId)) {
        target = device;
        break;
      }
    }
    if (!target) {
      return { accepted: false, reason: 'no-applied-route', confirmed: false };
    }
    const applied = target.knownApplied.get(sessionId);
    const confirmed = status === 'playing' && actualChannelId === applied.channelId;
    const report = {
      sessionId,
      actualChannelId,
      status,
      positionMs,
      confirmed,
      reportedAtMs: this.#clock.now(),
      boot: target.boot
    };
    target.appReports.set(sessionId, report);
    return { accepted: true, confirmed, report, expectedChannelId: applied.channelId };
  }

  playbackStateOf(sessionId) {
    for (const device of this.#devices.values()) {
      if (device.appReports.has(sessionId)) {
        return device.appReports.get(sessionId);
      }
    }
    return null;
  }

  appliedStateOf(sessionId) {
    for (const device of this.#devices.values()) {
      if (device.knownApplied.has(sessionId)) {
        return device.knownApplied.get(sessionId);
      }
    }
    return null;
  }

  /** 设备重启：boot 代际 +1，knownApplied 清空并发出重启帧（由服务层入日志）。 */
  restart(deviceId) {
    const device = this.#devices.get(deviceId);
    device.boot += 1;
    device.online = true;
    device.restartedAtMs = this.#clock.now();
    const knownApplied = [...device.knownApplied.values()];
    device.knownApplied.clear();
    device.appReports.clear();
    this.#failNext.delete(deviceId);
    return {
      deviceId,
      frameSource: device.frameSource,
      boot: device.boot,
      knownApplied: [],
      lostRoutes: knownApplied,
      atMs: device.restartedAtMs
    };
  }

  /** 服务端把持久化的期望路由重新下发到重启后的设备。 */
  reconcile(deviceId, desiredRoutes) {
    const device = this.#devices.get(deviceId);
    const reapplied = [];
    const stillMissing = [];
    for (const route of desiredRoutes) {
      const result = this.apply({ ...route, mode: route.mode ?? 'resume' });
      if (result.ok) {
        reapplied.push(result.applied);
      } else {
        stillMissing.push({ route, reason: result.reason });
      }
    }
    return {
      deviceId,
      boot: device.boot,
      reapplied,
      stillMissing,
      playbackConfirmed: false,
      note: '重新应用只代表控制器状态恢复，真实播放位置需等待 App 回报'
    };
  }

  #failResult(device, channelId, sessionId, requestId, reason) {
    return {
      ok: false,
      reason,
      applied: null,
      deviceId: device.id,
      channelId,
      sessionId,
      requestId,
      atMs: this.#clock.now()
    };
  }
}
