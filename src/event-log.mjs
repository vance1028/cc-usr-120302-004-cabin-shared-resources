/**
 * 事件溯源日志，两条轨道各自可识别：
 * - 原始设备帧：source/boot/seq 唯一，重传保留不同 deliveryId 但同一帧只生效一次；
 * - 域事件：服务自身决策（身份、申请、路由、接续、仲裁）。
 * 审计视图按发生时刻合并两轨，并标注该帧是否迟到于已处理的后续帧。
 */
export class EventLog {
  #frames = [];
  #frameKeys = new Set();
  #events = [];
  #seq = 0;

  recordFrame(envelope) {
    const { frame } = envelope;
    const dedupeKey = `${frame.source}|${frame.boot}|${frame.seq}`;
    const duplicate = this.#frameKeys.has(dedupeKey);
    const stored = {
      deliveryId: envelope.deliveryId,
      receivedAtMs: envelope.receivedAtMs,
      frame,
      dedupeKey,
      duplicate,
      accepted: !duplicate,
      appliedAtSeq: duplicate ? null : this.#seq
    };
    this.#frames.push(stored);
    this.#frameKeys.add(dedupeKey);
    return stored;
  }

  isFrameKnown(frame) {
    return this.#frameKeys.has(`${frame.source}|${frame.boot}|${frame.seq}`);
  }

  append(kind, payload = {}, { atMs, frameKey = null } = {}) {
    const event = {
      seq: this.#seq,
      atMs,
      kind,
      payload,
      sourceFrame: frameKey
    };
    this.#seq += 1;
    this.#events.push(event);
    return event;
  }

  get frames() {
    return this.#frames.map(frame => ({ ...frame }));
  }

  get events() {
    return this.#events.map(event => ({ ...event }));
  }

  eventsOfKind(kind) {
    return this.#events.filter(event => event.kind === kind).map(event => ({ ...event }));
  }

  /** 合并审计视图：先按观测时刻，再按域序号；重传帧标记 duplicate。 */
  auditTrail() {
    const frameItems = this.#frames.map(frame => ({
      track: 'frame',
      atMs: frame.frame.observedAtMs,
      order: frame.appliedAtSeq ?? Number.MAX_SAFE_INTEGER,
      duplicate: frame.duplicate,
      data: frame
    }));
    const eventItems = this.#events.map(event => ({
      track: 'domain',
      atMs: event.atMs,
      order: event.seq,
      duplicate: false,
      data: event
    }));
    return [...frameItems, ...eventItems]
      .sort((a, b) => (a.atMs - b.atMs) || (a.order - b.order));
  }
}
