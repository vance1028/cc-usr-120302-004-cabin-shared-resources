import { EventLog } from './event-log.mjs';
import { OccupancyRegistry } from './occupancy.mjs';
import { LockManager } from './lock-manager.mjs';
import { DeviceFleet } from './controller.mjs';
import { Clock } from './clock.mjs';
import { nextId } from './ids.mjs';
import { CabinError, DenialReason, toDenial } from './errors.mjs';
import {
  getChannel, reachableChannelIds, zoneOfSeat
} from './capabilities.mjs';
import {
  assertReachable, assertScopeAllowed, reevaluateConsent, buildAlternatives
} from './policy.mjs';

/**
 * 座舱共享资源服务。
 * 决策全部基于车型能力描述符与当前行程占用；不记忆“最后连接的手机”。
 *
 * App 三态（request.lifecycle）：
 *  - APPLIED      控制器已应用路由
 *  - PENDING      待生效（排队等待、设备故障、等待重启对账）
 *  - UNCONFIRMED  控制器已应用但真实播放位置未确认/与预期不符
 */
export class CabinService {
  #vehicle;
  #trip;
  #clock;
  #log = new EventLog();
  #occupancy;
  #locks = new LockManager();
  #fleet;
  #requests = new Map();
  #sessions = new Map();
  #continuations = new Map();
  #consents = new Map();
  #closed = false;
  #pendingGuidance = [];

  constructor({ vehicle, trip, clock = new Clock() }) {
    this.#vehicle = vehicle;
    this.#trip = trip;
    this.#clock = clock;
    this.#occupancy = new OccupancyRegistry(trip, vehicle);
    this.#fleet = new DeviceFleet(vehicle, clock);
    for (const person of trip.people) {
      const scopes = new Set();
      for (const [channelId, scopeList] of Object.entries(person.consents ?? {})) {
        void channelId;
        for (const scope of scopeList) scopes.add(scope);
      }
      this.#consents.set(person.id, [...scopes]);
    }
    for (const [channelId, personIds] of Object.entries(trip.initialGroupConsent ?? {})) {
      void channelId;
      for (const personId of personIds) {
        const existing = new Set(this.#consents.get(personId) ?? []);
        existing.add('cabin');
        this.#consents.set(personId, [...existing]);
      }
    }
  }

  get vehicle() { return this.#vehicle; }
  get trip() { return this.#trip; }
  get clock() { return this.#clock; }
  get fleet() { return this.#fleet; }
  get locks() { return this.#locks; }
  get occupancy() { return this.#occupancy; }

  // ---------------------------------------------------------------- 入座/离席

  joinSeat(input) {
    this.#assertOpen();
    const atMs = this.#clock.now();
    const occupant = this.#occupancy.authenticate(input);
    const seated = this.#occupancy.seat(input.seatId, { ...occupant, since: atMs });
    if (input.consents) {
      const key = this.#ownerKey(seated);
      const merged = new Set(this.#consents.get(key) ?? []);
      for (const scope of input.consents) merged.add(scope);
      this.#consents.set(key, [...merged]);
    }
    this.#log.append('seat-join', {
      seatId: input.seatId, occupant: seated, visitor: Boolean(input.visitor)
    }, { atMs });

    // 新入座者改变同乘范围：只重评与新席共享同一区域/全车范围的非私人通道
    const newSeat = zoneOfSeat(this.#vehicle, input.seatId);
    const suspended = [];
    for (const session of this.#sessions.values()) {
      if (!['active', 'partial', 'position-unconfirmed', 'active-unconfirmed'].includes(session.state)) continue;
      if (session.protected) continue;
      for (const channelId of session.channels) {
        const channel = getChannel(this.#vehicle, channelId);
        if (channel.record.scope === 'private') continue;
        if (channel.record.scope === 'zone' && !channel.record.seats.includes(input.seatId)) continue;
        if (channel.record.scope === 'zone') {
          const channelZone = zoneOfSeat(this.#vehicle, channel.record.seats[0]);
          if (channelZone !== newSeat) continue;
        }
        const { stillAllowed, missing } = reevaluateConsent({
          vehicle: this.#vehicle, occupancy: this.#occupancy,
          channelId, consents: this.#consents
        });
        if (!stillAllowed) {
          this.#suspendSession(session, `同乘同意变化（缺少 ${missing.join(', ')}）`);
          suspended.push(session.id);
        }
      }
    }

    // 导航属于需保留的行程服务：导航员入座后补发此前挂起的播报请求
    const replayed = [];
    if (seated.navOperator && this.#pendingGuidance.length > 0) {
      const pending = this.#pendingGuidance.splice(0);
      for (const payload of pending) {
        replayed.push(this.#handleGuidance(payload));
      }
    }
    return { ok: true, seatId: input.seatId, occupant: seated, suspended, replayed };
  }

  leaveSeat({ seatId, temporary = false }) {
    this.#assertOpen();
    const atMs = this.#clock.now();
    const occupant = this.#occupancy.occupantAt(seatId);
    if (!occupant) throw new CabinError(DenialReason.SEAT_EMPTY, `${seatId} 当前无人`);

    if (temporary) {
      this.#occupancy.markTemporaryAway(seatId);
      const affected = [];
      const freedChannels = [];
      for (const session of this.#activeSessionsOf(occupant, seatId)) {
        for (const channelId of session.channels) {
          this.#locks.release(channelId, session.lockKey);
          this.#fleet.remove({ channelId, sessionId: session.id });
          freedChannels.push(channelId);
        }
        this.#reserveContinuation(session, seatId, 'temporary-away');
        affected.push(session.id);
      }
      this.#log.append('seat-away', { seatId, occupant, sessions: affected }, { atMs });
      this.#reevaluateWaiters(freedChannels);
      return { ok: true, temporary: true, seatId, continuations: affected };
    }

    this.#occupancy.leave(seatId);
    const affected = [];
    const freedChannels = [];
    for (const session of this.#activeSessionsOf(occupant, seatId)) {
      for (const channelId of session.channels) {
        this.#locks.release(channelId, session.lockKey);
        this.#fleet.remove({ channelId, sessionId: session.id });
        freedChannels.push(channelId);
      }
      if (occupant.visitor) {
        session.state = 'terminated';
        session.endedAtMs = atMs;
        session.termination = '访客离席，会话终止';
      } else {
        session.state = 'suspended';
        this.#reserveContinuation(session, null, 'left-trip-seat');
      }
      affected.push(session.id);
    }
    this.#log.append('seat-leave', { seatId, occupant, sessions: affected }, { atMs });
    this.#reevaluateWaiters(freedChannels);
    return { ok: true, temporary: false, seatId, sessions: affected };
  }

  resumeAfterReturn({ seatId, credential, sessionId = null }) {
    this.#assertOpen();
    const atMs = this.#clock.now();
    const occupant = this.#occupancy.reoccupy(seatId, credential);
    this.#log.append('seat-return', { seatId, occupant }, { atMs });
    const targetIds = sessionId
      ? [sessionId]
      : [...this.#continuations.values()]
        .filter(item => item.ownerKey === this.#ownerKey(occupant) && item.eligibleSeats.includes(seatId))
        .map(item => item.sessionId);
    const resumed = [];
    for (const id of targetIds) {
      const continuation = this.#continuations.get(id);
      if (!continuation) continue;
      resumed.push(this.#resumeSession(id, seatId, continuation));
    }
    return { ok: true, seatId, resumed };
  }

  swapSeats({ seatA, seatB }) {
    this.#assertOpen();
    const atMs = this.#clock.now();
    const before = {
      a: this.#occupancy.occupantAt(seatA),
      b: this.#occupancy.occupantAt(seatB)
    };
    const moved = this.#occupancy.swapSeats(seatA, seatB);
    this.#log.append('seat-swap', { seatA, seatB, moved }, { atMs });

    // 会话随人不随手机：先挂起两侧会话并释放锁，再按新席能力决定接续
    const handledSessions = new Set();
    const results = [];
    const freedChannels = [];
    for (const [oldSeat, occupant] of [[seatA, before.a], [seatB, before.b]]) {
      const newSeat = oldSeat === seatA ? seatB : seatA;
      for (const session of this.#activeSessionsOf(occupant, oldSeat)) {
        if (handledSessions.has(session.id)) continue;
        handledSessions.add(session.id);
        for (const channelId of session.channels) {
          this.#locks.release(channelId, session.lockKey);
          this.#fleet.remove({ channelId, sessionId: session.id });
          freedChannels.push(channelId);
        }
        session.state = 'suspended';
        const reachable = reachableChannelIds(this.#vehicle, newSeat);
        const eligible = session.channels.filter(channelId => reachable.includes(channelId));
        if (eligible.length > 0) {
          this.#reserveContinuation(session, newSeat, 'seat-swap', eligible);
          results.push({ sessionId: session.id, owner: occupant.label, newSeat, continuation: true, eligible });
        } else {
          // 新席无可及通道：清理旧预留与接续登记，内容不跨席继承
          for (const channelId of session.channels) {
            this.#locks.dropReservation(channelId, session.id);
          }
          this.#continuations.delete(session.id);
          session.state = 'suspended';
          results.push({
            sessionId: session.id, owner: occupant.label, newSeat, continuation: false,
            reason: DenialReason.OUT_OF_REACH,
            alternatives: buildAlternatives({
              vehicle: this.#vehicle, occupancy: this.#occupancy,
              requester: { ...occupant, seatId: newSeat },
              contentScope: session.contentScope, lockManager: this.#locks, busyChannelId: null
            })
          });
        }
      }
    }
    this.#reevaluateWaiters([...new Set(freedChannels)]);
    return { ok: true, moved, sessions: results };
  }

  // ---------------------------------------------------------------- 乘员申请

  submitRequest(input) {
    this.#assertOpen();
    const atMs = this.#clock.now();
    const request = {
      id: nextId('req'),
      kind: input.kind,
      contentScope: input.contentScope ?? (input.kind === 'navigation' ? 'cabin' : 'private'),
      requesterKey: null,
      seatId: input.seatId,
      requestedChannels: input.channelIds ?? [],
      sessionId: input.sessionId ?? null,
      title: input.title ?? input.kind,
      offsetMs: input.offsetMs ?? 0,
      status: 'received',
      denial: null,
      alternatives: [],
      lockResults: [],
      createdAtMs: atMs,
      decidedAtMs: null,
      events: []
    };

    let requester;
    try {
      requester = this.#resolveRequester(input);
      request.requesterKey = this.#ownerKey(requester);
      if (request.kind === 'navigation') {
        request.requestedChannels = this.#selectNavigationChannels(request.requestedChannels);
        this.preemptForNavigation(request, request.requestedChannels);
      }
      for (const channelId of request.requestedChannels) {
        assertReachable(this.#vehicle, input.seatId, channelId);
        assertScopeAllowed({
          vehicle: this.#vehicle, occupancy: this.#occupancy,
          channelId, requester, contentScope: request.contentScope,
          consents: this.#consents,
          isProtected: this.#vehicle.routing.protectedKinds?.includes(request.kind)
        });
      }
      const outcome = this.#acquireAndApply(request, requester);
      request.status = outcome.status;
      request.denial = outcome.denial;
      request.alternatives = outcome.alternatives;
      request.lockResults = outcome.lockResults;
      request.decidedAtMs = this.#clock.now();
    } catch (error) {
      request.status = 'denied';
      request.denial = toDenial(error);
      request.alternatives = buildAlternatives({
        vehicle: this.#vehicle, occupancy: this.#occupancy,
        requester: requester ?? { seatId: input.seatId, label: '未知' },
        contentScope: request.contentScope,
        lockManager: this.#locks,
        busyChannelId: request.requestedChannels[0] ?? null
      });
      request.decidedAtMs = this.#clock.now();
      this.#log.append('request-denied', {
        requestId: request.id, kind: request.kind, denial: request.denial
      }, { atMs: this.#clock.now() });
    }

    this.#requests.set(request.id, request);
    return this.#requestView(request.id);
  }

  #acquireAndApply(request, requester) {
    const lockResults = [];
    const acquiredChannels = [];
    const sessionId = request.sessionId ?? nextId('sess');
    request.sessionId = sessionId;
    const lockKey = `request:${request.id}`;
    const session = this.#ensureSession(request, requester, sessionId, lockKey);

    for (const channelId of request.requestedChannels) {
      const channel = getChannel(this.#vehicle, channelId);
      const claim = {
        key: lockKey, requestId: request.id, sessionId,
        seatId: request.seatId, requesterKey: this.#ownerKey(requester),
        kind: request.kind, atMs: this.#clock.now()
      };
      const result = this.#locks.acquire(channelId, claim,
        { exclusive: channel?.exclusive !== false });
      lockResults.push({ channelId, ...result });
      if (result.status === 'acquired') {
        acquiredChannels.push(channelId);
      }
    }

    const allAcquired = lockResults.every(result => result.status === 'acquired');
    const anyQueued = lockResults.some(result => result.status === 'queued');

    if (anyQueued && !allAcquired) {
      session.state = 'waiting';
      session.controllerApplied = false;
      this.#log.append('request-queued', {
        requestId: request.id, sessionId, lockResults
      }, { atMs: this.#clock.now() });
      return {
        status: 'pending',
        denial: { code: DenialReason.EXCLUSIVE_BUSY, message: '部分独占通道忙，已排队等待', details: { lockResults } },
        alternatives: buildAlternatives({
          vehicle: this.#vehicle, occupancy: this.#occupancy, requester,
          contentScope: request.contentScope, lockManager: this.#locks,
          busyChannelId: lockResults.find(item => item.status === 'queued')?.channelId
        }),
        lockResults
      };
    }
    // 全部锁到手：经过控制器应用
    const applied = [];
    const failed = [];
    for (const channelId of acquiredChannels) {
      const result = this.#fleet.apply({
        channelId, sessionId, requestId: request.id,
        seatId: request.seatId, offsetMs: request.offsetMs,
        mode: session.state === 'continuation-reserved' ? 'resume' : 'start'
      });
      if (result.ok) {
        applied.push(result.applied);
      } else {
        failed.push({ channelId, reason: result.reason });
        this.#locks.release(channelId, lockKey);
      }
    }

    session.channels = [...new Set([...session.channels, ...applied.map(item => item.channelId)])];
    session.controllerApplied = applied.length > 0;
    session.state = applied.length > 0 ? (failed.length ? 'partial' : 'active') : 'pending-device';
    session.playbackConfirmed = false;

    for (const item of applied) {
      this.#log.append('route-applied', {
        requestId: request.id, sessionId, channelId: item.channelId,
        seatId: item.seatId, offsetMs: item.offsetMs, boot: item.boot
      }, { atMs: item.appliedAtMs });
    }
    if (failed.length) {
      this.#log.append('route-failed', { requestId: request.id, sessionId, failed }, { atMs: this.#clock.now() });
    }

    const denial = failed.length
      ? { code: DenialReason.DEVICE_UNAVAILABLE, message: '部分通道控制器未能应用', details: { failed } }
      : null;
    return {
      status: session.controllerApplied ? 'applied-unconfirmed' : 'pending',
      denial,
      alternatives: failed.length ? buildAlternatives({
        vehicle: this.#vehicle, occupancy: this.#occupancy, requester,
        contentScope: request.contentScope, lockManager: this.#locks, busyChannelId: null
      }) : [],
      lockResults
    };
  }

  /** App 回报实际播放位置；与路由不符时保持 UNCONFIRMED。 */
  reportPlayback(input) {
    const result = this.#fleet.reportPlayback(input);
    const session = this.#sessions.get(input.sessionId);
    if (session) {
      session.playbackConfirmed = result.confirmed;
      session.lastPlaybackReport = result.report ?? null;
      // 已确认的播放位置成为接续进度，保证重新入座后从真实位置继续
      if (result.confirmed && Number.isSafeInteger(input.positionMs)) {
        session.offsetMs = input.positionMs;
      }
      if (!result.confirmed) session.state = session.state === 'active' ? 'position-unconfirmed' : session.state;
    }
    this.#log.append('playback-report', {
      sessionId: input.sessionId, ...result
    }, { atMs: this.#clock.now(), frameKey: input._frameKey ?? null });
    return result;
  }

  cancelRequest(requestId) {
    const request = this.#requests.get(requestId);
    if (!request) throw new CabinError(DenialReason.UNKNOWN_REQUEST, `申请 ${requestId} 不存在`);
    const lockKey = `request:${requestId}`;
    const channels = request.lockResults.map(item => item.channelId);
    for (const channelId of channels) {
      this.#locks.cancelWait(channelId, lockKey);
      if (this.#locks.holderOf(channelId)?.key === lockKey) {
        this.#locks.release(channelId, lockKey);
        this.#fleet.remove({ channelId, sessionId: request.sessionId });
      }
    }
    request.status = 'cancelled';
    request.decidedAtMs = this.#clock.now();
    this.#log.append('request-cancelled', { requestId, sessionId: request.sessionId }, { atMs: this.#clock.now() });
    this.#reevaluateWaiters(channels);
    return { ok: true, requestId };
  }

  // ---------------------------------------------------------------- 设备帧入口

  /**
   * 接收一帧传输封装。source/boot/seq 去重；observedAt 与 receivedAt 各自保留。
   * 迟到的蓝牙帧不会追溯改变座席占用。
   */
  ingestFrame(envelope) {
    const stored = this.#log.recordFrame(envelope);
    if (stored.duplicate) {
      this.#log.append('frame-duplicate', {
        deliveryId: envelope.deliveryId, dedupeKey: stored.dedupeKey
      }, { atMs: this.#clock.now(), frameKey: stored.dedupeKey });
      return { ok: true, duplicate: true, dedupeKey: stored.dedupeKey };
    }
    const { frame } = envelope;
    const handler = this.#frameHandlers[frame.kind];
    const result = handler
      ? handler(frame.payload, stored.dedupeKey, frame)
      : { ok: true, unhandled: true };
    this.#log.append('frame-accepted', {
      deliveryId: envelope.deliveryId, kind: frame.kind, dedupeKey: stored.dedupeKey
    }, { atMs: this.#clock.now(), frameKey: stored.dedupeKey });
    return { ok: true, duplicate: false, result };
  }

  #frameHandlers = {
    'seat-join': (payload) => this.joinSeat({
      seatId: payload.seat,
      personId: payload.visitor ? null : payload.passenger,
      credential: payload.credential ?? this.#credentialFor(payload.passenger, payload.seat, payload.visitor),
      visitor: Boolean(payload.visitor),
      consents: payload.consents
    }),
    'seat-leave': (payload) => this.leaveSeat({
      seatId: payload.seat, temporary: Boolean(payload.temporary)
    }),
    'seat-move': (payload) => this.swapSeats({ seatA: payload.from, seatB: payload.to }),
    'still-paired': (payload, frameKey) => {
      // 关键策略：蓝牙保持配对不改变座席占用，只记录为可识别事件
      this.#log.append('bt-still-paired', {
        session: payload.session, oldSeat: payload.oldSeat
      }, { atMs: this.#clock.now(), frameKey });
      return { occupancyChanged: false };
    },
    'bt-reconnect': (payload, frameKey) => {
      this.#log.append('bt-reconnect', {
        session: payload.session, seat: payload.seat
      }, { atMs: this.#clock.now(), frameKey });
      return { occupancyChanged: false, note: '蓝牙重连仅登记，身份仍以座席凭据为准' };
    },
    'output-ready': (payload, frameKey) => {
      this.#log.append('output-ready', { ...payload }, { atMs: this.#clock.now(), frameKey });
      return this.#reevaluateWaiters([payload.device]);
    },
    'controller-restart': (payload, frameKey, frame) =>
      this.#handleRestart(payload, frameKey, frame),
    'guidance-request': (payload, frameKey) =>
      this.#handleGuidance(payload, frameKey),
    'route-applied': (payload, frameKey) => {
      this.#log.append('device-route-notice', { ...payload }, { atMs: this.#clock.now(), frameKey });
      return { noted: true };
    },
    'app-playback-report': (payload, frameKey) =>
      this.reportPlayback({ ...payload, actualChannelId: payload.actualOutput, _frameKey: frameKey })
  };

  #handleRestart(payload, frameKey, frame) {
    const device = this.#vehicle.devices.find(item =>
      item.frameSource === frame?.source || item.id === payload.device);
    const deviceId = device?.id ?? payload.device;
    const restart = this.#fleet.restart(deviceId);
    this.#log.append('controller-restart', {
      deviceId, boot: restart.boot, lostRoutes: restart.lostRoutes
    }, { atMs: restart.atMs, frameKey });

    // 以服务端持久化的会话路由为准，重新对账
    const desiredRoutes = [];
    for (const session of this.#sessions.values()) {
      if (!['active', 'partial', 'position-unconfirmed'].includes(session.state)) continue;
      for (const channelId of session.channels) {
        if (this.#fleet.deviceOfChannel(channelId) === deviceId) {
          desiredRoutes.push({
            channelId, sessionId: session.id, requestId: session.requestId,
            seatId: session.seatId, offsetMs: session.offsetMs
          });
          session.state = 'reconciling';
          session.playbackConfirmed = false;
        }
      }
    }
    const reconciliation = this.#fleet.reconcile(deviceId, desiredRoutes);
    for (const applied of reconciliation.reapplied) {
      const session = this.#sessions.get(applied.sessionId);
      if (session) {
        session.controllerApplied = true;
        session.state = 'active-unconfirmed';
      }
      this.#log.append('route-reapplied', {
        deviceId, sessionId: applied.sessionId, channelId: applied.channelId, boot: applied.boot
      }, { atMs: this.#clock.now(), frameKey });
    }
    this.#log.append('reconciliation', { ...reconciliation }, { atMs: this.#clock.now(), frameKey });
    return reconciliation;
  }

  #handleGuidance(payload, frameKey) {
    const driverSeat = this.#vehicle.seats.find(seat =>
      this.#occupancy.occupantAt(seat.id)?.navOperator)?.id
      ?? this.#vehicle.seats[0].id;
    const occupant = this.#occupancy.occupantAt(driverSeat);
    if (!occupant) {
      this.#pendingGuidance.push(payload);
      this.#log.append('guidance-deferred', { payload }, { atMs: this.#clock.now(), frameKey });
      return { deferred: true };
    }
    const request = this.submitRequest({
      kind: 'navigation',
      contentScope: 'cabin',
      seatId: driverSeat,
      personId: occupant.personId ?? undefined,
      credential: occupant.credential,
      channelIds: payload.outputs,
      title: '导航播报',
      deadlineMs: payload.deadlineMs,
      _preempt: true,
      _frameKey: frameKey
    });
    return request;
  }

  /**
   * 导航保护：候选共享通道被非保护会话占用时，挂起对方并让渡通道。
   * 被抢占者只保留接续资料（不保留锁）；导航结束后也不会自动切到全车扬声器。
   */
  preemptForNavigation(request, candidateOutputs) {
    const preempted = [];
    for (const channelId of candidateOutputs) {
      const holder = this.#locks.holderOf(channelId);
      if (!holder) continue;
      const holderSession = this.#sessions.get(holder.sessionId);
      if (holderSession && holderSession.kind !== 'navigation') {
        this.#suspendSession(holderSession, `为导航播报让渡 ${channelId}`);
        this.#locks.release(channelId, holder.key);
        this.#fleet.remove({ channelId, sessionId: holderSession.id });
        this.#reserveContinuation(holderSession, holderSession.seatId, 'nav-preempt', null,
          { reserveLocks: false });
        preempted.push(holderSession.id);
      }
    }
    if (preempted.length) {
      this.#log.append('navigation-preempt', {
        requestId: request?.id ?? null, preempted
      }, { atMs: this.#clock.now() });
    }
    return preempted;
  }

  /**
   * 导航按候选顺序选通道：非独占的前排高音可与其他内容并存，优先使用；
   * 独占共享通道仅在空闲时使用。绝不因为共享通道腾出就自动全车扩音。
   */
  #selectNavigationChannels(channelIds) {
    const selected = [];
    for (const channelId of channelIds) {
      const channel = getChannel(this.#vehicle, channelId);
      if (!channel) continue;
      if (!channel.exclusive) {
        selected.push(channelId);
        return selected;
      }
      if (this.#locks.isFree(channelId)) {
        selected.push(channelId);
        return selected;
      }
    }
    // 全部独占候选忙：由抢占策略决定让渡，返回第一个独占候选交给抢占处理
    const firstExclusive = channelIds.find(channelId =>
      getChannel(this.#vehicle, channelId)?.exclusive);
    return firstExclusive ? [firstExclusive] : channelIds.slice(0, 1);
  }

  // ---------------------------------------------------------------- 查询视图

  requestView(requestId) {
    return this.#requestView(requestId);
  }

  listRequests() {
    return [...this.#requests.keys()].map(id => this.#requestView(id));
  }

  listSessions() {
    return [...this.#sessions.values()].map(session => this.#sessionView(session));
  }

  listContinuations() {
    return [...this.#continuations.values()].map(item => ({ ...item }));
  }

  occupancyView() {
    return this.#occupancy.seatState;
  }

  lockView() {
    return this.#locks.snapshot();
  }

  deviceView() {
    return this.#fleet.devices;
  }

  /** 调度审计：谁请求了什么、控制器是否应用、播放是否确认、接续能否使用。 */
  audit() {
    return {
      trip: this.#trip.id,
      vehicle: this.#vehicle.vehicleModel,
      atMs: this.#clock.now(),
      occupancy: this.occupancyView(),
      requests: this.listRequests(),
      sessions: this.listSessions(),
      continuations: this.listContinuations(),
      locks: this.lockView(),
      devices: this.deviceView(),
      trail: this.#log.auditTrail().map(item => ({
        track: item.track, atMs: item.atMs, duplicate: item.duplicate,
        kind: item.track === 'frame' ? item.data.frame.kind : item.data.kind
      }))
    };
  }

  /** 重新入座后查询哪些内容可以接着使用。 */
  resumableFor(seatId, credential) {
    const occupant = this.#occupancy.occupantAt(seatId)
      ?? (this.#occupancy.statusOf(seatId) === 'temporarily-away'
        ? this.#occupancy.occupantAt(seatId) : null);
    if (!occupant || occupant.credential !== credential) {
      throw new CabinError(DenialReason.BAD_CREDENTIAL, '凭据与座席占用者不符');
    }
    const key = this.#ownerKey(occupant);
    return [...this.#continuations.values()]
      .filter(item => item.ownerKey === key && item.eligibleSeats.includes(seatId))
      .map(item => {
        const session = this.#sessions.get(item.sessionId);
        return {
          ...item,
          title: session?.title,
          kind: session?.kind,
          positionMs: session?.offsetMs ?? 0,
          channelsStillFree: item.eligibleSeats.flatMap(seat =>
            reachableChannelIds(this.#vehicle, seat)
              .filter(channelId =>
                this.#locks.isFree(channelId)
                || this.#locks.reservationOf(channelId)?.sessionId === item.sessionId))
        };
      });
  }

  sweepExpired() {
    const dropped = this.#locks.sweepExpired(this.#clock.now());
    for (const item of dropped) {
      this.#continuations.delete(item.sessionId);
      const session = this.#sessions.get(item.sessionId);
      if (session && session.state === 'continuation-reserved') {
        session.state = 'suspended';
      }
      this.#log.append('continuation-expired', { ...item }, { atMs: this.#clock.now() });
    }
    return dropped;
  }

  closeTrip() {
    this.#closed = true;
    this.#log.append('trip-closed', { tripId: this.#trip.id }, { atMs: this.#clock.now() });
    return { ok: true };
  }

  // ---------------------------------------------------------------- 内部辅助

  #resolveRequester(input) {
    const occupant = this.#occupancy.occupantAt(input.seatId);
    if (!occupant) {
      throw new CabinError(DenialReason.SEAT_EMPTY,
        `${input.seatId} 无人在座，申请必须来自实际占用者`);
    }
    if (input.credential && input.credential !== occupant.credential) {
      throw new CabinError(DenialReason.BAD_CREDENTIAL, '申请凭据与当前座席占用者不符');
    }
    if (input.personId && occupant.personId && input.personId !== occupant.personId) {
      throw new CabinError(DenialReason.BAD_CREDENTIAL, '申请身份与座席登记身份不符');
    }
    return occupant;
  }

  #credentialFor(personId, seatId, visitor) {
    if (visitor) return this.#trip.guestPasses?.[seatId];
    const person = this.#trip.people.find(item => item.id === personId);
    return person?.credential;
  }

  #ensureSession(request, requester, sessionId, lockKey) {
    let session = this.#sessions.get(sessionId);
    if (!session) {
      session = {
        id: sessionId,
        kind: request.kind,
        title: request.title,
        contentScope: request.contentScope,
        ownerPersonId: requester.personId,
        ownerLabel: requester.label,
        ownerKey: this.#ownerKey(requester),
        seatId: request.seatId,
        requestId: request.id,
        lockKey,
        state: 'starting',
        channels: [],
        offsetMs: request.offsetMs,
        controllerApplied: false,
        playbackConfirmed: false,
        lastPlaybackReport: null,
        protected: request.kind === 'navigation',
        startedAtMs: this.#clock.now()
      };
      this.#sessions.set(sessionId, session);
      this.#log.append('session-created', {
        sessionId, kind: session.kind, owner: session.ownerLabel, seatId: session.seatId
      }, { atMs: this.#clock.now() });
    }
    return session;
  }

  #suspendSession(session, reason) {
    session.state = 'suspended';
    session.playbackConfirmed = false;
    session.suspendReason = reason;
    this.#log.append('session-suspended', {
      sessionId: session.id, reason
    }, { atMs: this.#clock.now() });
  }

  #reserveContinuation(session, preferredSeat, reason, explicitEligible = null,
    { reserveLocks = true } = {}) {
    const ttl = this.#vehicle.routing.reservationTtlMs ?? 900000;
    const eligibleSeats = explicitEligible
      ? [preferredSeat].filter(Boolean)
      : this.#eligibleSeatsFor(session, preferredSeat);
    if (eligibleSeats.length === 0) {
      session.state = 'suspended';
      return null;
    }
    const targetSeat = eligibleSeats[0];
    const reachable = reachableChannelIds(this.#vehicle, targetSeat);
    const reservableChannels = explicitEligible
      ? session.channels.filter(channelId => reachable.includes(channelId))
      : session.channels;
    const expiresAtMs = this.#clock.now() + ttl;
    if (reserveLocks) {
      for (const channelId of reservableChannels) {
        if (this.#locks.reservationOf(channelId)?.sessionId === session.id) continue;
        this.#locks.reserve(channelId, {
          sessionId: session.id, ownerKey: session.ownerKey,
          eligibleSeats, expiresAtMs, reason
        });
      }
    }
    session.state = 'continuation-reserved';
    const record = {
      sessionId: session.id, ownerKey: session.ownerKey, reason,
      eligibleSeats, channels: [...reservableChannels],
      positionMs: session.offsetMs, expiresAtMs,
      lockReserved: reserveLocks,
      createdAtMs: this.#clock.now()
    };
    this.#continuations.set(session.id, record);
    this.#log.append('continuation-reserved', record, { atMs: this.#clock.now() });
    return record;
  }

  #eligibleSeatsFor(session, preferredSeat) {
    const seats = [];
    if (preferredSeat) {
      const reachable = reachableChannelIds(this.#vehicle, preferredSeat);
      if (session.channels.every(channelId => reachable.includes(channelId))) {
        seats.push(preferredSeat);
      }
    }
    for (const seat of this.#vehicle.seats) {
      if (seat.id === preferredSeat) continue;
      const reachable = reachableChannelIds(this.#vehicle, seat.id);
      if (session.channels.every(channelId => reachable.includes(channelId))) {
        seats.push(seat.id);
      }
    }
    return seats;
  }

  #resumeSession(sessionId, seatId, continuation) {
    const session = this.#sessions.get(sessionId);
    const lockKey = `resume:${sessionId}:${nextId('lk')}`;
    const channels = continuation.channels.filter(channelId =>
      reachableChannelIds(this.#vehicle, seatId).includes(channelId));
    for (const channelId of channels) {
      this.#locks.consumeReservation(channelId, sessionId, {
        key: lockKey, sessionId, seatId, kind: session.kind,
        requesterKey: continuation.ownerKey, atMs: this.#clock.now()
      });
      const result = this.#fleet.apply({
        channelId, sessionId, requestId: session.requestId,
        seatId, offsetMs: continuation.positionMs, mode: 'resume'
      });
      if (!result.ok) {
        this.#log.append('resume-apply-failed', { sessionId, channelId, reason: result.reason },
          { atMs: this.#clock.now() });
      } else {
        this.#log.append('session-resumed', {
          sessionId, seatId, channelId, offsetMs: continuation.positionMs
        }, { atMs: this.#clock.now() });
      }
    }
    session.seatId = seatId;
    session.state = 'active-unconfirmed';
    session.controllerApplied = true;
    session.playbackConfirmed = false;
    session.channels = channels;
    this.#continuations.delete(sessionId);
    return { sessionId, seatId, channels, playbackConfirmed: false };
  }

  #activeSessionsOf(occupant, seatId) {
    const key = this.#ownerKey(occupant);
    return [...this.#sessions.values()].filter(session =>
      session.ownerKey === key && session.seatId === seatId
      && ['active', 'partial', 'position-unconfirmed', 'active-unconfirmed'].includes(session.state));
  }

  #reevaluateWaiters(channelIds) {
    const promoted = [];
    for (const channelId of channelIds) {
      const head = this.#locks.headWaiter(channelId);
      if (!head) continue;
      const request = this.#requests.get(head.requestId);
      if (!request || request.status === 'cancelled') {
        this.#locks.cancelWait(channelId, head.key);
        continue;
      }
      if (!this.#occupancy.isOccupied(head.seatId)) {
        request.status = 'pending';
        continue;
      }
      // 重新核验同乘同意：排队期间座席组合可能已变化
      try {
        const requester = this.#occupancy.occupantAt(head.seatId);
        assertScopeAllowed({
          vehicle: this.#vehicle, occupancy: this.#occupancy,
          channelId, requester,
          contentScope: request.contentScope, consents: this.#consents,
          isProtected: this.#vehicle.routing.protectedKinds?.includes(request.kind)
        });
      } catch {
        request.status = 'denied';
        request.denial = { code: DenialReason.CONSENT_MISSING,
          message: '排队期间同乘同意变化，申请已失效', details: {} };
        this.#locks.cancelWait(channelId, head.key);
        continue;
      }
      const holder = this.#locks.promoteHead(channelId);
      if (!holder) continue;
      const session = this.#sessions.get(head.sessionId);
      const applyResult = this.#fleet.apply({
        channelId, sessionId: head.sessionId, requestId: head.requestId,
        seatId: head.seatId, offsetMs: request.offsetMs,
        mode: session?.state === 'continuation-reserved' ? 'resume' : 'start'
      });
      if (!applyResult.ok) {
        request.status = 'pending';
        request.denial = { code: DenialReason.DEVICE_UNAVAILABLE,
          message: '队头提升时控制器不可用', details: { failed: applyResult.reason } };
        continue;
      }
      request.status = 'applied-unconfirmed';
      request.denial = null;
      request.alternatives = [];
      if (session) {
        session.state = 'active-unconfirmed';
        session.controllerApplied = true;
        session.channels = [...new Set([...session.channels, channelId])];
      }
      promoted.push({ channelId, requestId: request.id });
      this.#log.append('waiter-promoted', {
        channelId, requestId: request.id, sessionId: head.sessionId
      }, { atMs: this.#clock.now() });
    }
    return promoted;
  }

  #requestView(requestId) {
    const request = this.#requests.get(requestId);
    const session = request.sessionId ? this.#sessions.get(request.sessionId) : null;
    const controllerState = request.status === 'applied-unconfirmed' || session?.controllerApplied
      ? 'APPLIED'
      : request.status === 'pending' ? 'PENDING' : 'NOT_APPLIED';
    const playbackState = session?.playbackConfirmed ? 'CONFIRMED' : 'UNCONFIRMED';
    let lifecycle;
    if (request.status === 'denied' || request.status === 'cancelled') {
      lifecycle = request.status === 'denied' ? 'DENIED' : 'CANCELLED';
    } else if (controllerState === 'PENDING') {
      lifecycle = 'PENDING';
    } else if (playbackState === 'CONFIRMED') {
      lifecycle = 'PLAYING_CONFIRMED';
    } else {
      lifecycle = 'UNCONFIRMED';
    }
    return {
      requestId: request.id,
      kind: request.kind,
      title: request.title,
      seatId: request.seatId,
      requesterKey: request.requesterKey,
      requestedChannels: request.requestedChannels,
      sessionId: request.sessionId,
      lifecycle,
      controllerState,
      playbackState,
      denial: request.denial,
      alternatives: request.alternatives,
      lockResults: request.lockResults,
      createdAtMs: request.createdAtMs,
      decidedAtMs: request.decidedAtMs
    };
  }

  #sessionView(session) {
    return {
      sessionId: session.id,
      kind: session.kind,
      title: session.title,
      contentScope: session.contentScope,
      owner: session.ownerLabel,
      ownerKey: session.ownerKey,
      seatId: session.seatId,
      state: session.state,
      channels: [...session.channels],
      controllerApplied: session.controllerApplied,
      playbackConfirmed: session.playbackConfirmed,
      protected: session.protected,
      offsetMs: session.offsetMs,
      lastPlaybackReport: session.lastPlaybackReport
    };
  }

  #ownerKey(occupant) {
    return occupant.personId ? `person:${occupant.personId}` : `visitor:${occupant.seatId}`;
  }

  #assertOpen() {
    if (this.#closed) {
      throw new CabinError(DenialReason.TRIP_CLOSED, `行程 ${this.#trip.id} 已关闭`);
    }
  }
}
