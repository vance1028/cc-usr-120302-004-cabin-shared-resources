import test from 'node:test';
import assert from 'node:assert/strict';
import { buildService, cred, seatAll } from './helpers.mjs';

test('三态：已应用未确认 → App 一致回报后确认；不符回报保持未确认', () => {
  const { service, trip } = buildService();
  seatAll(service, trip, [
    { seat: 'rear-left', person: 'guest-l' }
  ]);
  const request = service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear-left',
    personId: 'guest-l', credential: cred(trip, 'guest-l'),
    channelIds: ['headphone-l'], title: '播客', offsetMs: 5000
  });
  assert.equal(request.controllerState, 'APPLIED');
  assert.equal(request.playbackState, 'UNCONFIRMED');
  assert.equal(request.lifecycle, 'UNCONFIRMED');

  const wrong = service.reportPlayback({
    sessionId: request.sessionId, actualChannelId: 'shared-audio',
    status: 'playing', positionMs: 5000
  });
  assert.equal(wrong.confirmed, false);
  assert.equal(service.requestView(request.requestId).lifecycle, 'UNCONFIRMED');

  const right = service.reportPlayback({
    sessionId: request.sessionId, actualChannelId: 'headphone-l',
    status: 'playing', positionMs: 5000
  });
  assert.equal(right.confirmed, true);
  assert.equal(service.requestView(request.requestId).lifecycle, 'PLAYING_CONFIRMED');
});

test('临时下车：释放物理通道并登记接续；回座后从原位置恢复且仍需重新确认', () => {
  const { service, trip } = buildService();
  seatAll(service, trip, [{ seat: 'rear-left', person: 'guest-l' }]);
  const request = service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear-left',
    personId: 'guest-l', credential: cred(trip, 'guest-l'),
    channelIds: ['headphone-l'], title: '播客', offsetMs: 9000
  });
  service.reportPlayback({
    sessionId: request.sessionId, actualChannelId: 'headphone-l',
    status: 'playing', positionMs: 9000
  });
  service.leaveSeat({ seatId: 'rear-left', temporary: true });
  assert.equal(service.lockView()['headphone-l'].holder, null);
  const continuations = service.listContinuations();
  assert.equal(continuations.length, 1);
  assert.equal(continuations[0].positionMs, 9000);

  const resumable = service.resumableFor('rear-left', cred(trip, 'guest-l'));
  assert.equal(resumable[0].sessionId, request.sessionId);

  const resume = service.resumeAfterReturn({
    seatId: 'rear-left', credential: cred(trip, 'guest-l')
  });
  assert.equal(resume.resumed[0].channels[0], 'headphone-l');
  const view = service.requestView(request.requestId);
  assert.equal(view.controllerState, 'APPLIED');
  assert.equal(view.playbackState, 'UNCONFIRMED');
});

test('访客离席终止会话，不产生接续资料', () => {
  const { service, trip } = buildService();
  service.joinSeat({
    seatId: 'rear-left', visitor: true,
    credential: trip.guestPasses['rear-left']
  });
  const request = service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear-left',
    channelIds: ['headphone-l'], title: '访客节目'
  });
  service.leaveSeat({ seatId: 'rear-left', temporary: false });
  const session = service.listSessions().find(s => s.sessionId === request.sessionId);
  assert.equal(session.state, 'terminated');
  assert.equal(service.listContinuations().length, 0);
});

test('控制器重启：boot 增加、路由清空，服务端重对账后播放确认归零', () => {
  const { service, trip, clock } = buildService();
  seatAll(service, trip, [{ seat: 'front', person: 'driver' }]);
  const nav = service.submitRequest({
    kind: 'navigation', contentScope: 'cabin', seatId: 'front',
    personId: 'driver', credential: cred(trip, 'driver'),
    channelIds: ['front-tweeter'], title: '导航'
  });
  service.reportPlayback({
    sessionId: nav.sessionId, actualChannelId: 'front-tweeter',
    status: 'playing', positionMs: 0
  });
  assert.equal(service.requestView(nav.requestId).lifecycle, 'PLAYING_CONFIRMED');
  const beforeBoot = service.deviceView().find(d => d.id === 'hu-front').boot;

  clock.advance(1000);
  service.ingestFrame({
    deliveryId: 'r1', receivedAtMs: clock.now(),
    frame: { source: 'nav', boot: beforeBoot + 1, seq: 1, kind: 'controller-restart',
      observedAtMs: clock.now(), payload: { knownApplied: [] } }
  });

  const device = service.deviceView().find(d => d.id === 'hu-front');
  assert.equal(device.boot, beforeBoot + 1);
  assert.equal(device.knownApplied[0].sessionId, nav.sessionId);
  assert.equal(service.requestView(nav.requestId).playbackState, 'UNCONFIRMED');
});

test('接续位置取自已确认的真实播放回报，而不是申请时的初始偏移', () => {
  const { service, trip } = buildService();
  seatAll(service, trip, [{ seat: 'rear-left', person: 'guest-l' }]);
  const request = service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear-left',
    personId: 'guest-l', credential: cred(trip, 'guest-l'),
    channelIds: ['headphone-l'], title: '播客', offsetMs: 0
  });
  service.reportPlayback({
    sessionId: request.sessionId, actualChannelId: 'headphone-l',
    status: 'playing', positionMs: 12345
  });
  service.leaveSeat({ seatId: 'rear-left', temporary: true });
  const resumable = service.resumableFor('rear-left', cred(trip, 'guest-l'));
  assert.equal(resumable[0].positionMs, 12345);
});

test('接续预留到期后被清扫，不再阻塞新申请', () => {
  const { service, trip, clock } = buildService('mini');
  seatAll(service, trip, [{ seat: 'rear', person: 'ev-pal' }]);
  const request = service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear',
    personId: 'ev-pal', credential: cred(trip, 'ev-pal'),
    channelIds: ['headphone-shared'], title: '节目'
  });
  service.leaveSeat({ seatId: 'rear', temporary: true });
  assert.equal(service.lockView()['headphone-shared'].reservation.sessionId, request.sessionId);
  clock.advance(300001);
  const dropped = service.sweepExpired();
  assert.equal(dropped[0].sessionId, request.sessionId);
  assert.equal(service.lockView()['headphone-shared'].reservation, null);
});
