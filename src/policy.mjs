import { CabinError, DenialReason } from './errors.mjs';
import { findOutput, findDisplay, getChannel } from './capabilities.mjs';

/**
 * 同乘范围与同意策略。
 * 私人内容只能在“请求者实际占用的设备”上出现，
 * 共享/区域范围内容需要当前同乘者同意——同意按人核对，不按最后连接的手机。
 */

export function assertReachable(vehicle, seatId, channelId) {
  const output = findOutput(vehicle, channelId);
  if (output) {
    if (!output.seats.includes(seatId)) {
      throw new CabinError(DenialReason.OUT_OF_REACH,
        `输出 ${channelId} 不在 ${seatId} 的可及范围内`, { reachable: output.seats });
    }
    return output;
  }
  const display = findDisplay(vehicle, channelId);
  if (display) {
    if (!display.seats.includes(seatId)) {
      throw new CabinError(DenialReason.OUT_OF_REACH,
        `显示区 ${channelId} 不在 ${seatId} 的可及范围内`, { reachable: display.seats });
    }
    return display;
  }
  throw new CabinError(DenialReason.OUT_OF_REACH, `通道 ${channelId} 在该车型上不存在`);
}

function occupantsSharingScope(occupancy, vehicle, channel) {
  if (channel.scope === 'private') {
    return [];
  }
  if (channel.scope === 'cabin') {
    return occupancy.occupiedSeats().map(entry => entry.occupant);
  }
  // zone 范围：与该通道关联的所有座席中当前有人在座者
  return channel.seats
    .filter(seatId => occupancy.isOccupied(seatId))
    .map(seatId => occupancy.occupantAt(seatId));
}

/**
 * 校验一条私人/共享内容是否允许出现在目标通道。
 * @param contentScope 'private' | 'zone' | 'cabin'
 * @param consents 当前行程的同乘同意快照 Map<personId|visitor-key, string[]>
 */
export function assertScopeAllowed({ vehicle, occupancy, channelId, requester, contentScope, consents, isProtected = false }) {
  const channel = getChannel(vehicle, channelId);
  if (!channel) {
    throw new CabinError(DenialReason.OUT_OF_REACH, `通道 ${channelId} 不存在`);
  }
  const record = channel.record;

  // 导航等受保护行程服务豁免同乘同意，但仍受可及范围约束
  if (isProtected) {
    if (!record.seats.includes(requester.seatId)) {
      throw new CabinError(DenialReason.OUT_OF_REACH,
        `受保护服务通道 ${channelId} 不在 ${requester.seatId} 的可及范围内`);
    }
    return { allowed: true, witnesses: [], protected: true };
  }

  if (contentScope === 'private') {
    // 私人节目只能出现在请求者实际占用席可及的私人通道，或其被授权的私人显示区
    if (record.scope === 'cabin') {
      throw new CabinError(DenialReason.SCOPE_DENIED,
        '私人节目不允许投放到全车共享通道');
    }
    if (record.scope === 'zone') {
      const otherOccupants = record.seats.filter(seatId =>
        occupancy.isOccupied(seatId) && seatId !== requester.seatId);
      if (otherOccupants.length > 0) {
        throw new CabinError(DenialReason.SCOPE_DENIED,
          `私人节目不能出现在有其他同乘者的 ${channelId}（同乘席：${otherOccupants.join(', ')}）`);
      }
      if (!record.seats.includes(requester.seatId)) {
        throw new CabinError(DenialReason.OUT_OF_REACH,
          `显示区 ${channelId} 不属于 ${requester.seatId}`);
      }
    }
    if (record.scope === 'private' && !record.seats.includes(requester.seatId)) {
      throw new CabinError(DenialReason.OUT_OF_REACH,
        `私人通道 ${channelId} 不属于 ${requester.seatId}`);
    }
    return { allowed: true, witnesses: [] };
  }

  // 共享内容：需要同乘范围中的每个当前占用者同意
  const witnesses = occupantsSharingScope(occupancy, vehicle, record);
  const missing = [];
  for (const witness of witnesses) {
    const key = witness.personId ?? `visitor:${witness.seatId}`;
    const granted = consents.get(key) ?? [];
    if (!granted.includes(record.scope)) {
      missing.push({ seatId: witness.seatId, label: witness.label, key });
    }
  }
  if (missing.length > 0) {
    throw new CabinError(DenialReason.CONSENT_MISSING,
      `${channelId} 的同乘同意不足，缺少 ${missing.map(item => item.label).join('、')} 的同意`,
      { missing: missing.map(item => item.key) });
  }
  return { allowed: true, witnesses: witnesses.map(witness => witness.personId ?? `visitor:${witness.seatId}`) };
}

/**
 * 换位/新入座后，重新计算某个共享通道上的会话是否仍满足同意条件。
 * 不满足的会话由服务层挂起，绝不继续在该通道播放。
 */
export function reevaluateConsent({ vehicle, occupancy, channelId, consents }) {
  const channel = getChannel(vehicle, channelId);
  if (!channel || channel.record.scope === 'private') {
    return { stillAllowed: true, missing: [] };
  }
  const witnesses = occupantsSharingScope(occupancy, vehicle, channel.record);
  const missing = [];
  for (const witness of witnesses) {
    const key = witness.personId ?? `visitor:${witness.seatId}`;
    const granted = consents.get(key) ?? [];
    if (!granted.includes(channel.record.scope)) {
      missing.push(key);
    }
  }
  return { stillAllowed: missing.length === 0, missing };
}

/** 为请求者计算可替代方案（私人输出 / 等待 / 其他区域）。 */
export function buildAlternatives({ vehicle, occupancy, requester, contentScope, lockManager, busyChannelId }) {
  const alternatives = [];
  const reachableOutputs = vehicle.outputs.filter(output => output.seats.includes(requester.seatId));
  for (const output of reachableOutputs) {
    if (output.id === busyChannelId) continue;
    if (output.scope === 'cabin') continue;
    if (lockManager.isFree(output.id)) {
      alternatives.push({
        type: 'private-output',
        channelId: output.id,
        label: output.label,
        scope: output.scope,
        effect: `改接到 ${output.label}，播放位置随会话保留`
      });
    }
  }
  if (busyChannelId) {
    alternatives.push({
      type: 'wait',
      channelId: busyChannelId,
      position: lockManager.waiterCount(busyChannelId) + 1,
      effect: '保留接续位置排队，通道释放时按队头授予，不会自动扩大播放范围'
    });
  }
  const otherDisplays = vehicle.displays.filter(display =>
    display.seats.includes(requester.seatId) && display.id !== busyChannelId);
  for (const display of otherDisplays) {
    if (lockManager.isFree(display.id)) {
      alternatives.push({
        type: 'other-zone',
        channelId: display.id,
        label: display.label,
        effect: `改用 ${display.label}，原通道锁释放`
      });
    }
  }
  return alternatives;
}
