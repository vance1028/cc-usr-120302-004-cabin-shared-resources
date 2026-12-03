import { createService } from '../src/factory.mjs';
import { section, step, printRequest, printAudit } from './helpers.mjs';

/**
 * 接驳车 R4：同一套服务代码，只换车型描述符与行程资料。
 * 能力差异：共享音频不向后排开放、仅 rear-left 有耳机、rear-bench 无屏幕。
 */
const { service } = createService({
  vehicleFile: new URL('../fixtures/vehicles/shuttle-van.json', import.meta.url),
  tripFile: new URL('../fixtures/trips/trip-77.json', import.meta.url)
});
const trip = service.trip;
const credential = personId => trip.people.find(p => p.id === personId).credential;

section('R4 能力差异｜GET /capabilities 的数据决定一切，服务代码零改动');
process.stdout.write(`输出通道: ${service.vehicle.outputs.map(o => `${o.id}（可及: ${o.seats.join('/')}）`).join('；')}\n`);

service.joinSeat({ seatId: 'front', personId: 'shuttle-driver', credential: credential('shuttle-driver') });
service.joinSeat({ seatId: 'rear-left', personId: 'rider-a', credential: credential('rider-a') });
service.joinSeat({ seatId: 'rear-right', personId: 'rider-b', credential: credential('rider-b') });

section('差异 1｜rear-right 没有任何私人音频输出：私人音频申请被能力拦截并给出真实可达方案');
const riderB = service.submitRequest({
  kind: 'audio', contentScope: 'private', seatId: 'rear-right',
  personId: 'rider-b', credential: credential('rider-b'),
  channelIds: ['headphone-l'], title: '右后想听私人音乐'
});
printRequest(riderB);

section('差异 2｜rear-left 的耳机独占：第二请求排队，队头位置可见，不会抢占');
const first = service.submitRequest({
  kind: 'audio', contentScope: 'private', seatId: 'rear-left',
  personId: 'rider-a', credential: credential('rider-a'),
  channelIds: ['headphone-l'], title: '乘客甲音乐'
});
printRequest(first);
const second = service.submitRequest({
  kind: 'audio', contentScope: 'private', seatId: 'rear-left',
  personId: 'rider-a', credential: credential('rider-a'),
  channelIds: ['headphone-l'], title: '乘客甲第二个节目'
});
printRequest(second);

section('差异 3｜导航候选只有 shared-audio，且该通道后排不可及：能力边界天然隔离前后排');
const nav = service.submitRequest({
  kind: 'navigation', contentScope: 'cabin', seatId: 'front',
  personId: 'shuttle-driver', credential: credential('shuttle-driver'),
  channelIds: service.vehicle.routing.navigation.candidateOutputs,
  title: '接驳导航播报'
});
printRequest(nav);

section('差异 4｜末排长条席访客：没有可及屏幕/耳机，申请被拒且替代方案为空（能力如实回报）');
service.joinSeat({
  seatId: 'rear-bench', visitor: true,
  credential: trip.guestPasses['rear-bench'], consents: []
});
const bench = service.submitRequest({
  kind: 'video', contentScope: 'private', seatId: 'rear-bench',
  channelIds: ['rear-screen'], title: '末排访客投屏'
});
printRequest(bench);

section('差异 5｜调度员释放首个节目后，排队请求按队头提升（仍需 App 回报播放位置）');
step(`取消 ${first.requestId}，观察 ${second.requestId} 的状态迁移`);
service.cancelRequest(first.requestId);
printRequest(service.requestView(second.requestId));

section('R4 审计');
printAudit(service);
process.stdout.write('\n接驳车演示结束。\n');
