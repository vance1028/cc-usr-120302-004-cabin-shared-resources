import test from 'node:test';
import assert from 'node:assert/strict';
import { buildService, cred, seatAll } from './helpers.mjs';
import { Simulator } from '../src/simulator.mjs';
import { readCapture } from '../tools/read-capture.mjs';

test('source/boot/seq 去重：重传帧只生效一次，deliveryId 可不同', () => {
  const { service, clock } = buildService();
  const sim = new Simulator(clock);
  const frame = sim.stillPaired({ session: 's', oldSeat: 'rear-left' });
  const first = service.ingestFrame(frame);
  const retry = sim.retransmit(frame);
  const second = service.ingestFrame(retry);
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  const btEvents = service.audit().trail.filter(item => item.kind === 'bt-still-paired');
  assert.equal(btEvents.length, 1);
});

test('observedAt 早于 receivedAt 的迟到帧不回溯改变当前占用', () => {
  const { service, trip, clock } = buildService();
  const sim = new Simulator(clock);
  seatAll(service, trip, [
    { seat: 'rear-left', person: 'guest-l' },
    { seat: 'rear-right', person: 'guest-r' }
  ]);
  const move = sim.seatMove({
    passenger: 'guest-l', from: 'rear-left', to: 'rear-right', tripId: trip.id
  });
  service.ingestFrame(move);
  assert.equal(service.occupancyView()['rear-right'].occupant.personId, 'guest-l');

  clock.advance(20000);
  const late = sim.lateFrame(sim.stillPaired({ session: 's', oldSeat: 'rear-left' }));
  service.ingestFrame(late);
  // 占用维持换位后的状态
  assert.equal(service.occupancyView()['rear-right'].occupant.personId, 'guest-l');
});

test('回放仓库采集文件：六类帧均可处理，重传被识别，无异常', () => {
  const { service, trip, clock } = buildService();
  seatAll(service, trip, [
    { seat: 'front', person: 'driver' },
    { seat: 'rear-left', person: 'guest-l' },
    { seat: 'rear-right', person: 'guest-r' }
  ]);
  const envelopes = readCapture(new URL('../fixtures/capture.ndjson', import.meta.url));
  const results = [];
  for (const envelope of envelopes) {
    clock.set(envelope.receivedAtMs);
    results.push(service.ingestFrame(envelope));
  }
  assert.equal(results.filter(r => r.duplicate).length, 1);
  assert.equal(results.filter(r => !r.duplicate).length, envelopes.length - 1);
  const kinds = new Set(service.audit().trail.map(item => item.kind));
  for (const kind of ['seat-swap', 'controller-restart', 'bt-still-paired', 'guidance-request']) {
    assert.ok(kinds.has(kind), `缺少 ${kind} 轨迹`);
  }
});

test('guidance-request 帧驱动导航申请，且不打断已有后排私人会话', () => {
  const { service, trip, clock } = buildService();
  const sim = new Simulator(clock);
  seatAll(service, trip, [
    { seat: 'front', person: 'driver' },
    { seat: 'rear-left', person: 'guest-l' }
  ]);
  const audio = service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear-left',
    personId: 'guest-l', credential: cred(trip, 'guest-l'),
    channelIds: ['headphone-l'], title: '后排节目'
  });
  const frame = sim.guidanceRequest({
    source: 'nav', boot: 1, deadlineMs: clock.now() + 6000,
    outputs: ['front-tweeter', 'shared-audio']
  });
  const result = service.ingestFrame(frame);
  assert.equal(result.result.lifecycle, 'UNCONFIRMED');
  const rearSession = service.listSessions().find(s => s.sessionId === audio.sessionId);
  assert.equal(rearSession.state, 'active');
});
