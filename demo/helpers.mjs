/** 演示输出辅助：把三态与审计结果转成可读中文。 */

const LIFECYCLE_TEXT = {
  APPLIED: '控制器已应用，等待真实播放回报',
  PENDING: '待生效：已登记但资源/设备尚未就绪',
  UNCONFIRMED: '控制器已应用，但实际播放位置未确认',
  PLAYING_CONFIRMED: '已在预期通道实际播放',
  DENIED: '申请被拒绝',
  CANCELLED: '申请已取消'
};

export function lifecycleText(view) {
  return LIFECYCLE_TEXT[view.lifecycle] ?? view.lifecycle;
}

export function section(title) {
  process.stdout.write(`\n${'═'.repeat(72)}\n${title}\n${'─'.repeat(72)}\n`);
}

export function step(title) {
  process.stdout.write(`\n▸ ${title}\n`);
}

export function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function printRequest(view) {
  const lines = [
    `申请 ${view.requestId}（${view.title}）→ ${view.lifecycleText ?? lifecycleText(view)}`,
    `  控制器状态: ${view.controllerState}  播放确认: ${view.playbackState}`,
    `  目标通道: ${view.requestedChannels.join(', ') || '（无）'}  会话: ${view.sessionId}`
  ];
  if (view.denial) {
    lines.push(`  拒绝原因: [${view.denial.code}] ${view.denial.message}`);
  }
  if (view.alternatives?.length) {
    lines.push('  可替代方案:');
    for (const option of view.alternatives) {
      lines.push(`    - [${option.type}] ${option.channelId ?? ''} ${option.label ?? ''}：${option.effect}`);
    }
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

export function printAudit(service) {
  const audit = service.audit();
  process.stdout.write('\n— 座席占用 —\n');
  for (const [seatId, state] of Object.entries(audit.occupancy)) {
    const who = state.occupant ? `${state.occupant.label}（${state.occupant.personId ?? '访客'}）` : '空';
    process.stdout.write(`  ${seatId}: ${state.status} / ${who}\n`);
  }
  process.stdout.write('\n— 通道锁 —\n');
  for (const [channelId, lock] of Object.entries(audit.locks)) {
    const holder = lock.holder ? `${lock.holder.sessionId}（${lock.holder.kind}）` : '空闲';
    const reservation = lock.reservation ? `预留→${lock.reservation.sessionId}` : '无预留';
    const waiters = lock.waiters.length ? ` 等待队列: ${lock.waiters.map(w => w.requestId).join('→')}` : '';
    process.stdout.write(`  ${channelId}: ${holder} | ${reservation}${waiters}\n`);
  }
  process.stdout.write('\n— 接续资料 —\n');
  if (audit.continuations.length === 0) {
    process.stdout.write('  （无）\n');
  }
  for (const item of audit.continuations) {
    process.stdout.write(`  会话 ${item.sessionId}: 可回座席 ${item.eligibleSeats.join('/')}，`
      + `通道 ${item.channels.join('/')}，位置 ${item.positionMs}ms，锁预留=${item.lockReserved}\n`);
  }
  process.stdout.write('\n— 设备应用 —\n');
  for (const device of audit.devices) {
    const routes = device.knownApplied.map(r => `${r.sessionId}@${r.channelId}`).join(', ') || '无';
    const reports = device.appReports.map(r => `${r.sessionId}:${r.confirmed ? '已确认' : '未确认'}`).join(', ') || '无回报';
    process.stdout.write(`  ${device.id} boot=${device.boot} 在线=${device.online}\n    路由: ${routes}\n    回报: ${reports}\n`);
  }
  process.stdout.write('\n— 审计轨迹（帧/域事件）—\n');
  for (const item of audit.trail) {
    const flag = item.duplicate ? ' [重传]' : '';
    process.stdout.write(`  t=${String(item.atMs).padStart(6)} ${item.track === 'frame' ? '设备帧' : '域事件'} ${item.kind}${flag}\n`);
  }
}
