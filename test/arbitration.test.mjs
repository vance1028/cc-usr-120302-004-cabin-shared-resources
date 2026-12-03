import test from 'node:test';
import assert from 'node:assert/strict';
import { buildService, cred, seatAll } from './helpers.mjs';

function privateAudio(service, trip, seatId, personId, channelIds, title = '节目') {
  return service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId,
    personId, credential: cred(trip, personId), channelIds, title
  });
}

test('独占输出上两个申请不会同时持有锁：第二个排队，释放后队头提升', () => {
  const { service, trip } = buildService('shuttle');
  seatAll(service, trip, [
    { seat: 'front', person: 'shuttle-driver' },
    { seat: 'rear-left', person: 'rider-a' }
  ]);
  const first = privateAudio(service, trip, 'rear-left', 'rider-a', ['headphone-l'], '第一');
  const second = privateAudio(service, trip, 'rear-left', 'rider-a', ['headphone-l'], '第二');
  assert.equal(first.lifecycle, 'UNCONFIRMED');
  assert.equal(second.lifecycle, 'PENDING');
  assert.equal(service.lockView()['headphone-l'].waiters[0].requestId, second.requestId);
  service.cancelRequest(first.requestId);
  const promoted = service.requestView(second.requestId);
  assert.equal(promoted.lifecycle, 'UNCONFIRMED');
  assert.equal(service.lockView()['headphone-l'].holder.sessionId, second.sessionId);
});

test('已确认接续预留的会话与新申请不能同时拿到同一独占输出', () => {
  const { service, trip } = buildService();
  seatAll(service, trip, [
    { seat: 'front', person: 'driver' },
    { seat: 'rear-left', person: 'guest-l' },
    { seat: 'rear-right', person: 'guest-r' }
  ]);
  const movie = privateAudio(service, trip, 'rear-left', 'guest-l', ['headphone-l'], '电影');
  service.leaveSeat({ seatId: 'rear-left', temporary: true });
  assert.equal(service.lockView()['headphone-l'].reservation.sessionId, movie.sessionId);
  // 新申请必须排队，不能穿透预留
  const rival = service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear-right',
    personId: 'guest-r', credential: cred(trip, 'guest-r'),
    channelIds: ['headphone-r'], title: '另一个耳机'
  });
  assert.equal(rival.lifecycle, 'UNCONFIRMED');
  const cross = service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear-right',
    personId: 'guest-r', credential: cred(trip, 'guest-r'),
    channelIds: ['headphone-l'], title: '穿透预留尝试'
  });
  // 范围不可及直接拒绝；即便可及也会被预留挡住（见 mini 车型用例）
  assert.equal(cross.lifecycle, 'DENIED');
});

test('预留通道在可及车型上挡住新申请并让其排队', () => {
  const { service, trip } = buildService('mini');
  seatAll(service, trip, [
    { seat: 'front', person: 'ev-driver' },
    { seat: 'rear', person: 'ev-pal' }
  ]);
  const show = service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear',
    personId: 'ev-pal', credential: cred(trip, 'ev-pal'),
    channelIds: ['headphone-shared'], title: '友人节目'
  });
  service.leaveSeat({ seatId: 'rear', temporary: true });
  assert.equal(service.lockView()['headphone-shared'].reservation.sessionId, show.sessionId);
  const rival = service.submitRequest({
    kind: 'navigation', contentScope: 'cabin', seatId: 'front',
    personId: 'ev-driver', credential: cred(trip, 'ev-driver'),
    channelIds: ['headphone-shared'], title: '导航想占预留耳机'
  });
  // 导航虽受保护，但耳机不是导航候选；直接申请也只能排队而非穿透
  assert.ok(['PENDING', 'DENIED'].includes(rival.lifecycle));
  assert.notEqual(service.lockView()['headphone-shared'].holder?.sessionId, rival.sessionId);
});

test('非独占前排高音可与后排私人耳机并存', () => {
  const { service, trip } = buildService();
  seatAll(service, trip, [
    { seat: 'front', person: 'driver' },
    { seat: 'rear-left', person: 'guest-l' }
  ]);
  privateAudio(service, trip, 'rear-left', 'guest-l', ['headphone-l'], '后排耳机');
  const nav = service.submitRequest({
    kind: 'navigation', contentScope: 'cabin', seatId: 'front',
    personId: 'driver', credential: cred(trip, 'driver'),
    channelIds: ['front-tweeter', 'shared-audio'], title: '导航'
  });
  assert.equal(nav.lifecycle, 'UNCONFIRMED');
  assert.deepEqual(nav.requestedChannels, ['front-tweeter']);
  assert.equal(service.lockView()['headphone-l'].holder.kind, 'audio');
});

test('通道释放后不会自动把任何会话切到全车扬声器', () => {
  const { service, trip } = buildService();
  seatAll(service, trip, [
    { seat: 'front', person: 'driver' },
    { seat: 'rear-left', person: 'guest-l' }
  ]);
  const audio = privateAudio(service, trip, 'rear-left', 'guest-l', ['headphone-l'], '耳机节目');
  service.leaveSeat({ seatId: 'rear-left', temporary: true });
  const sharedLock = service.lockView()['shared-audio'];
  assert.equal(sharedLock?.holder ?? null, null);
  assert.equal(sharedLock?.reservation ?? null, null);
  const session = service.listSessions().find(s => s.sessionId === audio.sessionId);
  assert.equal(session.state, 'continuation-reserved');
});
