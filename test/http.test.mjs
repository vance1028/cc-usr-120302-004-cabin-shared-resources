import test from 'node:test';
import assert from 'node:assert/strict';
import { createService } from '../src/factory.mjs';
import { startHttpServer } from '../src/http-server.mjs';

const base = new URL('../fixtures/', import.meta.url);

async function withServer(run) {
  const { service } = createService({
    vehicleFile: new URL('vehicles/family-suv.json', base),
    tripFile: new URL('trips/trip-39.json', base)
  });
  const { server, port } = await startHttpServer(service, { port: 0 });
  try {
    await run({ base: `http://127.0.0.1:${port}`, service });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function call(url, init) {
  const res = await fetch(url, {
    headers: { 'content-type': 'application/json' },
    ...init
  });
  return { status: res.status, body: await res.json() };
}

test('HTTP：健康检查与能力查询', async () => {
  await withServer(async ({ base }) => {
    const health = await call(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.body.vehicle, 'family-suv');
    const caps = await call(`${base}/capabilities`);
    assert.ok(caps.body.outputs.some(o => o.id === 'shared-audio'));
  });
});

test('HTTP：入座→申请→播放回报的完整三态迁移', async () => {
  await withServer(async ({ base, service }) => {
    const credential = service.trip.people.find(p => p.id === 'guest-l').credential;
    const join = await call(`${base}/seats/join`, {
      method: 'POST',
      body: JSON.stringify({ seatId: 'rear-left', personId: 'guest-l', credential })
    });
    assert.equal(join.status, 200);

    const created = await call(`${base}/requests`, {
      method: 'POST',
      body: JSON.stringify({
        kind: 'audio', contentScope: 'private', seatId: 'rear-left',
        personId: 'guest-l', credential, channelIds: ['headphone-l'], title: 'HTTP 节目'
      })
    });
    assert.equal(created.body.lifecycle, 'UNCONFIRMED');
    assert.equal(created.body.controllerState, 'APPLIED');

    const report = await call(`${base}/playback/report`, {
      method: 'POST',
      body: JSON.stringify({
        sessionId: created.body.sessionId, actualChannelId: 'headphone-l',
        status: 'playing', positionMs: 0
      })
    });
    assert.equal(report.body.confirmed, true);

    const detail = await call(`${base}/requests/detail?requestId=${created.body.requestId}`);
    assert.equal(detail.body.lifecycle, 'PLAYING_CONFIRMED');
  });
});

test('HTTP：违规申请返回 422 与结构化拒绝码，服务不崩溃', async () => {
  await withServer(async ({ base }) => {
    const denied = await call(`${base}/requests`, {
      method: 'POST',
      body: JSON.stringify({
        kind: 'audio', contentScope: 'private', seatId: 'rear-left',
        channelIds: ['shared-audio'], title: '空席越权'
      })
    });
    assert.equal(denied.status, 422);
    assert.ok(denied.body.error.code);
  });
});

test('HTTP：设备重启入口产生 boot 代际与重对账记录', async () => {
  await withServer(async ({ base, service }) => {
    const credential = service.trip.people.find(p => p.id === 'driver').credential;
    await call(`${base}/seats/join`, {
      method: 'POST',
      body: JSON.stringify({ seatId: 'front', personId: 'driver', credential })
    });
    await call(`${base}/requests`, {
      method: 'POST',
      body: JSON.stringify({
        kind: 'navigation', contentScope: 'cabin', seatId: 'front',
        personId: 'driver', credential, channelIds: ['front-tweeter'], title: '导航'
      })
    });
    const restart = await call(`${base}/devices/restart`, {
      method: 'POST', body: JSON.stringify({ deviceId: 'hu-front' })
    });
    assert.equal(restart.status, 200);
    const device = service.deviceView().find(d => d.id === 'hu-front');
    assert.equal(device.boot, 2);
  });
});

test('HTTP：审计接口包含请求、会话、锁、设备与轨迹五类视图', async () => {
  await withServer(async ({ base }) => {
    const audit = await call(`${base}/audit`);
    for (const key of ['requests', 'sessions', 'continuations', 'locks', 'devices', 'trail', 'occupancy']) {
      assert.ok(Object.hasOwn(audit.body, key), `审计缺少 ${key}`);
    }
  });
});
