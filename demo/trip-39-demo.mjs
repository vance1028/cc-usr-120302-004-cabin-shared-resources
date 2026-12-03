import { createService } from '../src/factory.mjs';
import { Simulator } from '../src/simulator.mjs';
import { section, step, printRequest, printAudit } from './helpers.mjs';

const { service, clock } = createService({
  vehicleFile: new URL('../fixtures/vehicles/family-suv.json', import.meta.url),
  tripFile: new URL('../fixtures/trips/trip-39.json', import.meta.url)
});
const trip = service.trip;
const credential = personId => trip.people.find(p => p.id === personId).credential;
const sim = new Simulator(clock);

section('场景 0｜乘员凭“座席 + 行程凭据”入座；蓝牙配对不是身份来源');
service.joinSeat({ seatId: 'front', personId: 'driver', credential: credential('driver') });
service.joinSeat({ seatId: 'rear-left', personId: 'guest-l', credential: credential('guest-l') });
service.joinSeat({ seatId: 'rear-right', personId: 'guest-r', credential: credential('guest-r') });
printAudit(service);

section('场景 1｜后排私人节目走私人耳机：申请成功先到“已应用未确认”，App 回报后才确认播放位置');
const audio = service.submitRequest({
  kind: 'audio', contentScope: 'private', seatId: 'rear-left',
  personId: 'guest-l', credential: credential('guest-l'),
  channelIds: ['headphone-l'], title: '私人播客', offsetMs: 8000
});
printRequest(audio);
step('真实 App 回报实际播放位置与路由一致');
const report = service.reportPlayback({
  sessionId: audio.sessionId, actualChannelId: 'headphone-l',
  status: 'playing', positionMs: 8000
});
process.stdout.write(`播放确认: ${report.confirmed}\n`);
printRequest(service.requestView(audio.requestId));
step('若 App 回报的实际通道与路由不符，则保持 UNCONFIRMED 而不是谎报成功');
const mismatch = service.reportPlayback({
  sessionId: audio.sessionId, actualChannelId: 'shared-audio',
  status: 'playing', positionMs: 8000
});
process.stdout.write(`不符回报的确认结果: ${mismatch.confirmed}（预期 false）\n`);

section('场景 2｜另一座席新请求同一独占输出：不可与已确认会话同时拿到，进入排队并看到实际变化');
const greedy = service.submitRequest({
  kind: 'audio', contentScope: 'private', seatId: 'rear-right',
  personId: 'guest-r', credential: credential('guest-r'),
  channelIds: ['headphone-r'], title: '右后私人音乐'
});
printRequest(greedy);
step('headphone-r 与 headphone-l 是不同设备，正常成功；再请求不可及的 headphone-l 应被范围拦截');
const outOfReach = service.submitRequest({
  kind: 'audio', contentScope: 'private', seatId: 'rear-right',
  personId: 'guest-r', credential: credential('guest-r'),
  channelIds: ['headphone-l'], title: '右后想用左耳机'
});
printRequest(outOfReach);

section('场景 3｜导航是受保护行程服务：走非独占前排高音，不打断后排，也不自动扩到共享通道');
clock.advance(10000);
const navFrame = sim.guidanceRequest({
  source: 'nav', boot: 1, deadlineMs: clock.now() + 6000,
  outputs: ['front-tweeter', 'shared-audio']
});
const navResult = service.ingestFrame(navFrame);
printRequest(service.requestView(navResult.result.requestId));
step('前排高音可与后排耳机并存；shared-audio 保持空闲，没有任何自动切换');

section('场景 4｜私人节目禁止投放到全车扬声器：拒绝并给出私人输出/等待/其他区域的实际变化');
const toCabin = service.submitRequest({
  kind: 'audio', contentScope: 'private', seatId: 'rear-left',
  personId: 'guest-l', credential: credential('guest-l'),
  channelIds: ['shared-audio'], title: '想把私人播客切全车喇叭'
});
printRequest(toCabin);

section('场景 5｜临时下车：人走蓝牙未必断——still-paired 帧可识别但不改变占用，会话转接续预留并释放通道');
clock.advance(5000);
service.leaveSeat({ seatId: 'rear-left', temporary: true });
const btFrame = sim.stillPaired({ source: 'bluetooth', boot: 1, session: audio.sessionId, oldSeat: 'rear-left' });
const btResult = service.ingestFrame(btFrame);
process.stdout.write(`蓝牙保持配对帧处理: ${JSON.stringify(btResult.result)}（occupancyChanged 必须为 false）\n`);
step('headphone-l 已释放，guest-r 的新申请若排队该通道可被队头提升；先看当前接续与锁状态');
printAudit(service);

section('场景 6｜同帧重传：deliveryId 不同、source/boot/seq 相同，只生效一次');
const retry = sim.retransmit(btFrame);
const retryResult = service.ingestFrame(retry);
process.stdout.write(`重传处理: duplicate=${retryResult.duplicate}（预期 true）\n`);

section('场景 7｜重新入座：凭据核验后接续恢复，从 8000ms 继续；控制器先应用，播放仍需 App 回报');
clock.advance(3000);
const resumable = service.resumableFor('rear-left', credential('guest-l'));
process.stdout.write(`可接续内容:\n${JSON.stringify(resumable, null, 2)}\n`);
const resume = service.resumeAfterReturn({ seatId: 'rear-left', credential: credential('guest-l') });
process.stdout.write(`恢复结果:\n${JSON.stringify(resume, null, 2)}\n`);
printRequest(service.requestView(audio.requestId));
service.reportPlayback({
  sessionId: audio.sessionId, actualChannelId: 'headphone-l',
  status: 'playing', positionMs: 16000
});

section('场景 8｜座席互换：身份随人移动，新占用者不继承原席配置；按新席能力接续或释放');
clock.advance(2000);
const swap = service.swapSeats({ seatA: 'rear-left', seatB: 'rear-right' });
process.stdout.write(`换位后会话处置:\n${JSON.stringify(swap.sessions, null, 2)}\n`);
step('guest-l 换到 rear-right 后 headphone-l 不可及：系统只登记可及范围接续，不把内容留在错误座位');
step('此时若 guest-l 对 headphone-l 提新请求，会因 out-of-reach 被拦截（私人内容不跨席继承）');

section('场景 9｜控制器重启：boot 代际变化、knownApplied 清空，服务端按持久化路由重新对账');
clock.advance(4000);
const restartFrame = sim.controllerRestart({ source: 'nav', boot: 2, knownApplied: [] });
const restartResult = service.ingestFrame(restartFrame);
process.stdout.write(`对账结果:\n${JSON.stringify(restartResult.result, null, 2)}\n`);
step('重新应用 ≠ 实际播放：所有重对账会话 playbackConfirmed 回到 false，等待 App 再次回报');

section('场景 10｜访客模式：未绑定乘员凭访客凭据加入；离席即终止，不产生跨席继承');
service.leaveSeat({ seatId: 'rear-left', temporary: false });
const visitorJoin = service.joinSeat({
  seatId: 'rear-left', visitor: true,
  credential: trip.guestPasses['rear-left'], consents: []
});
process.stdout.write(`访客入座: ${visitorJoin.occupant.label}\n`);
const visitorReq = service.submitRequest({
  kind: 'audio', contentScope: 'private', seatId: 'rear-left',
  channelIds: ['headphone-l'], title: '访客私人音乐'
});
printRequest(visitorReq);
service.leaveSeat({ seatId: 'rear-left', temporary: false });
step('访客离席后会话应为 terminated，且不出现在接续资料中');
const visitorSession = service.listSessions().find(s => s.sessionId === visitorReq.sessionId);
process.stdout.write(`访客会话终态: ${visitorSession.state}（预期 terminated）\n`);

section('最终审计｜谁请求 / 控制器是否应用 / 播放是否确认 / 哪些内容可接续');
printAudit(service);
process.stdout.write('\n演示结束。\n');
