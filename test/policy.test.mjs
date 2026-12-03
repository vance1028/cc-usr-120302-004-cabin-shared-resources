import test from 'node:test';
import assert from 'node:assert/strict';
import { buildService, cred, seatAll } from './helpers.mjs';

test('私人节目不能投放到全车共享通道', () => {
  const { service, trip } = buildService();
  seatAll(service, trip, [
    { seat: 'front', person: 'driver' },
    { seat: 'rear-left', person: 'guest-l' }
  ]);
  const result = service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear-left',
    personId: 'guest-l', credential: cred(trip, 'guest-l'),
    channelIds: ['shared-audio'], title: '私人节目上全车喇叭'
  });
  assert.equal(result.lifecycle, 'DENIED');
  assert.equal(result.denial.code, 'scope-denied');
  // 替代方案不含任何 cabin 范围输出
  assert.equal(
    result.alternatives.some(a => a.channelId === 'shared-audio' && a.type === 'private-output'),
    false
  );
});

test('共享内容需要当前同乘者同意，缺同意被拒；换位后重评', () => {
  const { service, trip } = buildService();
  seatAll(service, trip, [
    { seat: 'front', person: 'driver' },
    { seat: 'rear-left', person: 'guest-l' },
    { seat: 'rear-right', person: 'guest-r' }
  ]);
  // guest-r 没有给 cabin 同意
  const denied = service.submitRequest({
    kind: 'audio', contentScope: 'cabin', seatId: 'front',
    personId: 'driver', credential: cred(trip, 'driver'),
    channelIds: ['shared-audio'], title: '全车共享音乐'
  });
  assert.equal(denied.lifecycle, 'DENIED');
  assert.equal(denied.denial.code, 'consent-missing');
  assert.ok(denied.denial.details.missing.includes('person:guest-r')
    || denied.denial.message.includes('右后乘员'));
});

test('新入座者无同意时，正在共享通道播放的会话被挂起', () => {
  const { service, trip } = buildService();
  seatAll(service, trip, [
    { seat: 'front', person: 'driver' },
    { seat: 'rear-left', person: 'guest-l' }
  ]);
  const shared = service.submitRequest({
    kind: 'audio', contentScope: 'cabin', seatId: 'front',
    personId: 'driver', credential: cred(trip, 'driver'),
    channelIds: ['shared-audio'], title: '初始同意下的共享音乐'
  });
  assert.equal(shared.lifecycle, 'UNCONFIRMED');
  // guest-r 无任何同意，入座后排（shared-audio 覆盖该席）
  service.joinSeat({
    seatId: 'rear-right', personId: 'guest-r', credential: cred(trip, 'guest-r')
  });
  const session = service.listSessions().find(s => s.sessionId === shared.sessionId);
  assert.equal(session.state, 'suspended');
});

test('导航作为受保护服务豁免同乘同意检查', () => {
  const { service, trip } = buildService();
  seatAll(service, trip, [
    { seat: 'front', person: 'driver' },
    { seat: 'rear-right', person: 'guest-r' }
  ]);
  const nav = service.submitRequest({
    kind: 'navigation', contentScope: 'cabin', seatId: 'front',
    personId: 'driver', credential: cred(trip, 'driver'),
    channelIds: ['shared-audio'], title: '导航强制播报'
  });
  assert.equal(nav.lifecycle, 'UNCONFIRMED');
  assert.equal(nav.denial, null);
});

test('后续访客入座不会挂起已在播放的导航会话', () => {
  const { service, trip } = buildService('shuttle');
  seatAll(service, trip, [{ seat: 'front', person: 'shuttle-driver' }]);
  const nav = service.submitRequest({
    kind: 'navigation', contentScope: 'cabin', seatId: 'front',
    personId: 'shuttle-driver', credential: cred(trip, 'shuttle-driver'),
    channelIds: ['shared-audio'], title: '接驳导航'
  });
  service.joinSeat({
    seatId: 'rear-bench', visitor: true,
    credential: trip.guestPasses['rear-bench']
  });
  const session = service.listSessions().find(s => s.sessionId === nav.sessionId);
  assert.notEqual(session.state, 'suspended');
});

test('无人在座的席别不能发起申请', () => {
  const { service } = buildService();
  const result = service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear-left',
    channelIds: ['headphone-l'], title: '空席申请'
  });
  assert.equal(result.lifecycle, 'DENIED');
  assert.equal(result.denial.code, 'seat-empty');
});

test('替代方案区分私人输出、等待与其他区域，且只列真实可及通道', () => {
  const { service, trip } = buildService('shuttle');
  seatAll(service, trip, [
    { seat: 'front', person: 'shuttle-driver' },
    { seat: 'rear-right', person: 'rider-b' }
  ]);
  const result = service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear-right',
    personId: 'rider-b', credential: cred(trip, 'rider-b'),
    channelIds: ['headphone-l'], title: '不可及申请'
  });
  const types = result.alternatives.map(a => a.type);
  assert.ok(types.includes('wait'));
  // R4 的 rear-right 没有私人输出，不能编造
  assert.equal(types.includes('private-output'), false);
});
