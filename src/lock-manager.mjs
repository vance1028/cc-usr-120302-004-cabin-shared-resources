import { CabinError, DenialReason } from './errors.mjs';

/**
 * 通道锁：显示区与输出都用同一套机制。
 * - holder 为活跃占用；reservation 为已确认的跨座接续预留，二者互斥。
 * - waiters 按 FIFO 排队，通道释放时只授予队头，不自动扩大播放范围。
 */
export class LockManager {
  #channels = new Map();

  #entry(channelId) {
    let entry = this.#channels.get(channelId);
    if (!entry) {
      entry = { holder: null, reservation: null, waiters: [] };
      this.#channels.set(channelId, entry);
    }
    return entry;
  }

  isFree(channelId) {
    const entry = this.#entry(channelId);
    return entry.holder === null && entry.reservation === null;
  }

  holderOf(channelId) {
    return this.#entry(channelId).holder;
  }

  reservationOf(channelId) {
    return this.#entry(channelId).reservation;
  }

  waiterCount(channelId) {
    return this.#entry(channelId).waiters.length;
  }

  /**
   * 尝试获取锁。
   * @returns {{status:'acquired'|'queued'|'denied', position?:number, conflict?:object}}
   */
  acquire(channelId, claim, { allowWait = true, exclusive = true } = {}) {
    const entry = this.#entry(channelId);
    // 非独占通道（如前排高音）允许混音并存，不进入等待队列
    if (!exclusive) {
      entry.holder = claim;
      return { status: 'acquired', mixed: true };
    }
    if (entry.holder && entry.holder.key !== claim.key) {
      if (!allowWait) {
        return { status: 'denied', conflict: entry.holder };
      }
      entry.waiters.push(claim);
      return { status: 'queued', position: entry.waiters.length, conflict: entry.holder };
    }
    if (entry.reservation && entry.reservation.sessionId !== claim.sessionId) {
      if (!allowWait) {
        return { status: 'denied', conflict: { type: 'reservation', ...entry.reservation } };
      }
      entry.waiters.push(claim);
      return { status: 'queued', position: entry.waiters.length, conflict: { type: 'reservation', ...entry.reservation } };
    }
    entry.holder = claim;
    entry.waiters = entry.waiters.filter(waiter => waiter.key !== claim.key);
    return { status: 'acquired' };
  }

  /** 接续预留：只登记不播放，与活跃占用互斥。 */
  reserve(channelId, reservation) {
    const entry = this.#entry(channelId);
    if (entry.holder && entry.holder.sessionId !== reservation.sessionId) {
      throw new CabinError(DenialReason.EXCLUSIVE_BUSY,
        `通道 ${channelId} 正被 ${entry.holder.sessionId} 占用，无法预留接续`, { conflict: entry.holder });
    }
    if (entry.reservation && entry.reservation.sessionId !== reservation.sessionId) {
      throw new CabinError(DenialReason.RESERVED_CONTINUATION,
        `通道 ${channelId} 已为 ${entry.reservation.sessionId} 预留接续`, { conflict: entry.reservation });
    }
    entry.reservation = { ...reservation, type: 'reservation' };
    return entry.reservation;
  }

  release(channelId, key) {
    const entry = this.#entry(channelId);
    if (entry.holder && entry.holder.key === key) {
      entry.holder = null;
      return true;
    }
    return false;
  }

  headWaiter(channelId) {
    return this.#entry(channelId).waiters[0] ?? null;
  }

  /**
   * 服务层确认队头申请仍有效后显式提升为持有者。
   * 锁管理器自己不提升、不切换应用，杜绝“通道一空就自动播放/扩音”。
   */
  promoteHead(channelId) {
    const entry = this.#entry(channelId);
    if (entry.holder || entry.reservation || entry.waiters.length === 0) {
      return null;
    }
    entry.holder = entry.waiters.shift();
    return entry.holder;
  }

  /** 预留转活跃占用（重新入座并恢复时调用）。 */
  consumeReservation(channelId, sessionId, claim) {
    const entry = this.#entry(channelId);
    if (!entry.reservation || entry.reservation.sessionId !== sessionId) {
      throw new CabinError(DenialReason.RESERVED_CONTINUATION,
        `通道 ${channelId} 没有会话 ${sessionId} 的接续预留`);
    }
    entry.reservation = null;
    entry.holder = { ...claim };
    entry.waiters = entry.waiters.filter(waiter => waiter.key !== claim.key);
    return entry.holder;
  }

  dropReservation(channelId, sessionId) {
    const entry = this.#entry(channelId);
    if (entry.reservation && entry.reservation.sessionId === sessionId) {
      entry.reservation = null;
      return true;
    }
    return false;
  }

  /** 过期预留清扫，nowMs 由域时钟提供。 */
  sweepExpired(nowMs) {
    const dropped = [];
    for (const [channelId, entry] of this.#channels) {
      if (entry.reservation && entry.reservation.expiresAtMs <= nowMs) {
        const expired = entry.reservation;
        entry.reservation = null;
        dropped.push({ channelId, ...expired });
      }
    }
    return dropped;
  }

  cancelWait(channelId, key) {
    const entry = this.#entry(channelId);
    const before = entry.waiters.length;
    entry.waiters = entry.waiters.filter(waiter => waiter.key !== key);
    return entry.waiters.length < before;
  }

  cancelWaitEverywhere(key) {
    const cancelled = [];
    for (const [channelId, entry] of this.#channels) {
      if (this.cancelWait(channelId, key)) {
        cancelled.push(channelId);
      }
    }
    return cancelled;
  }

  snapshot() {
    const result = {};
    for (const [channelId, entry] of this.#channels) {
      result[channelId] = {
        holder: entry.holder ? { ...entry.holder } : null,
        reservation: entry.reservation ? { ...entry.reservation } : null,
        waiters: entry.waiters.map(waiter => ({ ...waiter }))
      };
    }
    return result;
  }
}
