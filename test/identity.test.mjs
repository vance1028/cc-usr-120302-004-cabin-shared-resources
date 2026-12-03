import test from 'node:test';
import assert from 'node:assert/strict';
import { buildService, cred } from './helpers.mjs';

test('绑定乘员必须凭座席+行程凭据入座，凭据不符被拒绝', () => {
  const { service, trip } = buildService();
  assert.throws(
    () => service.joinSeat({ seatId: 'front', personId: 'driver', credential: 'wrong' }),
    error => error.code === 'bad-credential'
  );
  assert.throws(
    () => service.joinSeat({ seatId: 'rear-left', personId: 'driver', credential: cred(trip, 'driver') }),
    error => error.code === 'bad-credential'
  );
  const result = service.joinSeat({
    seatId: 'front', personId: 'driver', credential: cred(trip, 'driver')
  });
  assert.equal(result.ok, true);
  assert.equal(service.occupancyView().front.occupant.personId, 'driver');
});

test('访客凭访客凭据加入，且不能使用绑定乘员凭据', () => {
  const { service, trip } = buildService();
  assert.throws(
    () => service.joinSeat({ seatId: 'rear-left', visitor: true, credential: 'bad' }),
    error => error.code === 'bad-credential'
  );
  const join = service.joinSeat({
    seatId: 'rear-left', visitor: true,
    credential: trip.guestPasses['rear-left']
  });
  assert.equal(join.occupant.visitor, true);
  assert.equal(join.occupant.personId, null);
});

test('蓝牙 still-paired 与 bt-reconnect 都不改变座席占用', () => {
  const { service, trip } = buildService();
  service.joinSeat({ seatId: 'rear-left', personId: 'guest-l', credential: cred(trip, 'guest-l') });
  service.ingestFrame({
    deliveryId: 'b1', receivedAtMs: 100,
    frame: { source: 'bluetooth', boot: 1, seq: 1, kind: 'still-paired', observedAtMs: 90,
      payload: { session: 'sess-x', oldSeat: 'rear-left' } }
  });
  service.ingestFrame({
    deliveryId: 'b2', receivedAtMs: 120,
    frame: { source: 'bluetooth', boot: 1, seq: 2, kind: 'bt-reconnect', observedAtMs: 110,
      payload: { session: 'sess-x', seat: 'front' } }
  });
  assert.equal(service.occupancyView()['rear-left'].status, 'occupied');
  assert.equal(service.occupancyView().front.status, 'empty');
  const btEvents = service.audit().trail.filter(item => item.kind === 'bt-still-paired');
  assert.equal(btEvents.length, 1);
});

test('换位后身份随人移动，原席不保留个人配置', () => {
  const { service, trip } = buildService();
  service.joinSeat({ seatId: 'rear-left', personId: 'guest-l', credential: cred(trip, 'guest-l') });
  service.joinSeat({ seatId: 'rear-right', personId: 'guest-r', credential: cred(trip, 'guest-r') });
  service.swapSeats({ seatA: 'rear-left', seatB: 'rear-right' });
  assert.equal(service.occupancyView()['rear-left'].occupant.personId, 'guest-r');
  assert.equal(service.occupancyView()['rear-right'].occupant.personId, 'guest-l');
  const attempt = service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear-right',
    personId: 'guest-l', credential: cred(trip, 'guest-l'),
    channelIds: ['headphone-l'], title: '跨席继承尝试'
  });
  assert.equal(attempt.lifecycle, 'DENIED');
  assert.equal(attempt.denial.code, 'out-of-reach');
});

test('临时下车后必须本人凭据回座，他人凭据无效', () => {
  const { service, trip } = buildService();
  service.joinSeat({ seatId: 'rear-left', personId: 'guest-l', credential: cred(trip, 'guest-l') });
  service.leaveSeat({ seatId: 'rear-left', temporary: true });
  assert.equal(service.occupancyView()['rear-left'].status, 'temporarily-away');
  assert.throws(
    () => service.resumeAfterReturn({ seatId: 'rear-left', credential: cred(trip, 'guest-r') }),
    error => error.code === 'bad-credential'
  );
  const back = service.resumeAfterReturn({
    seatId: 'rear-left', credential: cred(trip, 'guest-l')
  });
  assert.equal(back.ok, true);
  assert.equal(service.occupancyView()['rear-left'].status, 'occupied');
});
