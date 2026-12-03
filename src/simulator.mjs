import { nextId } from './ids.mjs';

/**
 * 本地座席与控制器模拟器。产出与 fixtures/capture.ndjson 同构的传输封装：
 * 同一设备帧由 source/boot/seq 标识，重传只换 deliveryId；
 * observedAtMs（来源观测时刻）与 receivedAtMs（站点接收时刻）可以不同。
 */
export class Simulator {
  #clock;
  #transportLagMs;
  #seqs = new Map();

  constructor(clock, { transportLagMs = 0 } = {}) {
    this.#clock = clock;
    this.#transportLagMs = transportLagMs;
  }

  #nextSeq(source) {
    const value = (this.#seqs.get(source) ?? 0) + 1;
    this.#seqs.set(source, value);
    return value;
  }

  #envelope(source, boot, kind, payload, { observedAtMs = null, lagMs = this.#transportLagMs } = {}) {
    const observed = observedAtMs ?? this.#clock.now();
    return {
      deliveryId: nextId('d'),
      receivedAtMs: observed + lagMs,
      frame: { source, boot, seq: this.#nextSeq(source), kind, observedAtMs: observed, payload }
    };
  }

  /** 同帧重传：保留 source/boot/seq，仅更换投递编号并推后接收时刻。 */
  retransmit(envelope, { extraLagMs = 1000 } = {}) {
    return {
      deliveryId: nextId('retry-d'),
      receivedAtMs: envelope.receivedAtMs + extraLagMs,
      frame: envelope.frame
    };
  }

  seatMove({ source = 'seat-array', boot = 1, passenger, from, to, tripId, observedAtMs = null, lagMs }) {
    return this.#envelope(source, boot, 'seat-move', { passenger, from, to, trip: tripId }, { observedAtMs, lagMs });
  }

  seatJoin({ source = 'seat-array', boot = 1, passenger, seat, tripId, visitor = false, observedAtMs = null, lagMs }) {
    return this.#envelope(source, boot, 'seat-join', { passenger, seat, trip: tripId, visitor }, { observedAtMs, lagMs });
  }

  seatLeave({ source = 'seat-array', boot = 1, passenger, seat, tripId, temporary = false, observedAtMs = null, lagMs }) {
    return this.#envelope(source, boot, 'seat-leave', { passenger, seat, trip: tripId, temporary }, { observedAtMs, lagMs });
  }

  /** 蓝牙未必立即断开：人已离席，手机仍报告保持配对。 */
  stillPaired({ source = 'bluetooth', boot = 1, session, oldSeat, observedAtMs = null, lagMs }) {
    return this.#envelope(source, boot, 'still-paired', { session, oldSeat }, { observedAtMs, lagMs });
  }

  bluetoothReconnect({ source = 'bluetooth', boot = 1, session, seat, observedAtMs = null, lagMs }) {
    return this.#envelope(source, boot, 'bt-reconnect', { session, seat }, { observedAtMs, lagMs });
  }

  outputReady({ source, boot = 1, seat, device, exclusive = true, observedAtMs = null, lagMs }) {
    return this.#envelope(source, boot, 'output-ready', { seat, device, exclusive }, { observedAtMs, lagMs });
  }

  controllerRestart({ source, boot, knownApplied = [], observedAtMs = null, lagMs }) {
    return this.#envelope(source, boot, 'controller-restart', { knownApplied }, { observedAtMs, lagMs });
  }

  guidanceRequest({ source = 'nav', boot = 1, deadlineMs, outputs, observedAtMs = null, lagMs }) {
    return this.#envelope(source, boot, 'guidance-request', { deadlineMs, outputs }, { observedAtMs, lagMs });
  }

  routeApplied({ source, boot = 1, session, seat, output, request, offsetMs = 0, observedAtMs = null, lagMs }) {
    return this.#envelope(source, boot, 'route-applied',
      { session, seat, output, request, offsetMs }, { observedAtMs, lagMs });
  }

  /** 真实 App 回报实际播放位置。 */
  appReport({ source, boot = 1, session, actualOutput, status, positionMs, observedAtMs = null, lagMs }) {
    return this.#envelope(source, boot, 'app-playback-report',
      { session, actualOutput, status, positionMs }, { observedAtMs, lagMs });
  }

  /** 迟到帧：观测时刻早于当前时刻，接收时刻为现在，模拟网络乱序。 */
  lateFrame(envelope, { receiveDelayMs = 15000 } = {}) {
    return {
      deliveryId: nextId('late-d'),
      receivedAtMs: this.#clock.now() + receiveDelayMs,
      frame: envelope.frame
    };
  }
}
