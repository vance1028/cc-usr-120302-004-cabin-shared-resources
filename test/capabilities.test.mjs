import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateVehicle, loadVehicle } from '../src/capabilities.mjs';
import { createService } from '../src/factory.mjs';
import { buildService, cred, seatAll } from './helpers.mjs';

test('三款车型描述符均通过结构校验', () => {
  for (const file of [
    new URL('../fixtures/vehicles/family-suv.json', import.meta.url),
    new URL('../fixtures/vehicles/shuttle-van.json', import.meta.url),
    new URL('../fixtures/vehicles/mini-ev-coupe.json', import.meta.url)
  ]) {
    assert.doesNotThrow(() => validateVehicle(loadVehicle(file)));
  }
});

test('描述符引用不存在的输出/设备时校验失败', () => {
  const bad = {
    vehicleModel: 'bad', layoutId: 'X1',
    devices: [{ id: 'd1', frameSource: 's', kind: 'head-unit', outputs: ['ghost'] }],
    seats: [{ id: 's1', zone: 'z1' }],
    displays: [],
    outputs: [],
    routing: { navigation: { candidateOutputs: ['ghost'] } }
  };
  assert.throws(() => validateVehicle(bad), /不存在/);
});

test('私人输出必须声明为独占通道', () => {
  const bad = {
    vehicleModel: 'bad2', layoutId: 'X2',
    devices: [{ id: 'd1', frameSource: 's', kind: 'gateway', outputs: ['hp'] }],
    seats: [{ id: 's1', zone: 'z1' }],
    displays: [],
    outputs: [{ id: 'hp', type: 'headphone', exclusive: false, scope: 'private',
      seats: ['s1'], device: 'd1' }],
    routing: { navigation: { candidateOutputs: ['hp'] } }
  };
  assert.throws(() => validateVehicle(bad), /独占/);
});

test('新车型只加数据文件即可被同一套服务驱动', () => {
  const dir = tmpdir();
  const vehicleFile = join(dir, `vehicle-${Date.now()}.json`);
  const tripFile = join(dir, `trip-${Date.now()}.json`);
  const vehicle = {
    vehicleModel: 'tmp-rig', layoutId: 'RT',
    devices: [{ id: 'hu', frameSource: 'nav', kind: 'head-unit',
      displays: ['d1'], outputs: ['spk', 'hp'] }],
    seats: [{ id: 'only', zone: 'z' }],
    displays: [{ id: 'd1', scope: 'zone', uses: ['video'], seats: ['only'], device: 'hu' }],
    outputs: [
      { id: 'spk', type: 'speaker', exclusive: true, scope: 'cabin', seats: ['only'], device: 'hu' },
      { id: 'hp', type: 'headphone', exclusive: true, scope: 'private', seats: ['only'], device: 'hu' }
    ],
    routing: { neverAutoWiden: true, protectedKinds: ['navigation'],
      navigation: { candidateOutputs: ['spk'] }, reservationTtlMs: 1000 }
  };
  const trip = {
    id: 'trip-tmp', vehicleModel: 'tmp-rig', layoutId: 'RT',
    startsAtMs: 0, endsAtMs: 1000,
    people: [{ id: 'p1', label: '独行乘员', boundSeat: 'only',
      credential: 'trip:trip-tmp:seat:only:person:p1', navOperator: true, consents: {} }],
    guestPasses: {}, initialGroupConsent: {}
  };
  writeFileSync(vehicleFile, JSON.stringify(vehicle));
  writeFileSync(tripFile, JSON.stringify(trip));
  try {
    const { service } = createService({ vehicleFile, tripFile });
    service.joinSeat({ seatId: 'only', personId: 'p1', credential: trip.people[0].credential });
    const nav = service.submitRequest({
      kind: 'navigation', contentScope: 'cabin', seatId: 'only',
      personId: 'p1', credential: trip.people[0].credential,
      channelIds: ['spk'], title: '临时车型导航'
    });
    assert.equal(nav.lifecycle, 'UNCONFIRMED');
    assert.equal(service.vehicle.vehicleModel, 'tmp-rig');
  } finally {
    rmSync(vehicleFile, { force: true });
    rmSync(tripFile, { force: true });
  }
});

test('R4 与 R3 能力差异在仲裁结果上可见：同席第二耳机请求结果不同', () => {
  const suv = buildService('suv');
  seatAll(suv.service, suv.trip, [
    { seat: 'rear-right', person: 'guest-r' }
  ]);
  const suvResult = suv.service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear-right',
    personId: 'guest-r', credential: cred(suv.trip, 'guest-r'),
    channelIds: ['headphone-r'], title: 'R3 右后耳机'
  });
  assert.equal(suvResult.lifecycle, 'UNCONFIRMED');

  const shuttle = buildService('shuttle');
  seatAll(shuttle.service, shuttle.trip, [
    { seat: 'rear-right', person: 'rider-b' }
  ]);
  const shuttleResult = shuttle.service.submitRequest({
    kind: 'audio', contentScope: 'private', seatId: 'rear-right',
    personId: 'rider-b', credential: cred(shuttle.trip, 'rider-b'),
    channelIds: ['headphone-l'], title: 'R4 右后找耳机'
  });
  assert.equal(shuttleResult.lifecycle, 'DENIED');
  assert.equal(shuttleResult.denial.code, 'out-of-reach');
});
