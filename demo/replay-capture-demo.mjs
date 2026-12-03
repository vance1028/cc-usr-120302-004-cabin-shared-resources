import { resolve } from 'node:path';
import { readCapture } from '../tools/read-capture.mjs';
import { createService } from '../src/factory.mjs';
import { section, step, printAudit } from './helpers.mjs';

const captureFile = process.argv[2]
  ?? resolve('fixtures/capture.ndjson');
const { service, clock } = createService({
  vehicleFile: new URL('../fixtures/vehicles/family-suv.json', import.meta.url),
  tripFile: new URL('../fixtures/trips/trip-39.json', import.meta.url)
});
const trip = service.trip;
const credential = personId => trip.people.find(p => p.id === personId).credential;

section('采集回放准备｜按行程资料先建立座席占用（回放只处理设备帧，不虚构身份）');
service.joinSeat({ seatId: 'front', personId: 'driver', credential: credential('driver') });
service.joinSeat({ seatId: 'rear-left', personId: 'guest-l', credential: credential('guest-l') });
service.joinSeat({ seatId: 'rear-right', personId: 'guest-r', credential: credential('guest-r') });
const movie = service.submitRequest({
  kind: 'video', contentScope: 'private', seatId: 'rear-left',
  personId: 'guest-l', credential: credential('guest-l'),
  channelIds: ['headphone-l'], title: 'movie-l', offsetMs: 8000
});
process.stdout.write(`回放前会话: ${movie.sessionId}（对应采集帧中的 movie-l 语义）\n`);

section('按接收顺序回放采集帧｜observedAt 与 receivedAt 的差异、乱序与重传各自可识别');
const envelopes = readCapture(captureFile);
for (const envelope of envelopes) {
  clock.set(envelope.receivedAtMs);
  const { frame } = envelope;
  const known = service.ingestFrame(envelope);
  process.stdout.write(
    `投递 ${envelope.deliveryId.padEnd(9)} 接收=${String(envelope.receivedAtMs).padStart(6)} `
    + `观测=${String(frame.observedAtMs).padStart(6)} ${frame.kind.padStart(18)} `
    + (known.duplicate ? '[重传-去重]' : '')
    + '\n'
  );
}

section('回放结论｜迟到的 still-paired 未改变占用；重传只登记一次；换位与重启各自留痕');
step('蓝牙帧（d05）观测时刻 31000 但 46000 才收到：此时换位已完成，占用不回溯');
const trail = service.audit().trail.filter(item =>
  ['bt-still-paired', 'seat-swap', 'controller-restart', 'frame-duplicate'].includes(item.kind));
for (const item of trail) {
  process.stdout.write(`  t=${String(item.atMs).padStart(6)} ${item.kind}${item.duplicate ? ' [重传]' : ''}\n`);
}

section('回放后审计');
printAudit(service);
process.stdout.write('\n采集回放结束。\n');
