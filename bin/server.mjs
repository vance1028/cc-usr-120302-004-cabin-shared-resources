#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { createService } from '../src/factory.mjs';
import { startHttpServer } from '../src/http-server.mjs';

const { values } = parseArgs({
  options: {
    vehicle: { type: 'string', default: 'fixtures/vehicles/family-suv.json' },
    trip: { type: 'string', default: 'fixtures/trips/trip-39.json' },
    port: { type: 'string', default: '8137' },
    host: { type: 'string', default: '127.0.0.1' }
  }
});

const { service, clock } = createService({
  vehicleFile: resolve(values.vehicle),
  tripFile: resolve(values.trip)
});

const { port, host } = await startHttpServer(service, {
  port: Number(values.port), host: values.host
});

process.stdout.write([
  `座舱服务已启动：http://${host}:${port}`,
  `行程 ${service.trip.id} / 车型 ${service.vehicle.vehicleModel}（布局 ${service.vehicle.layoutId}）`,
  `时钟起点 ${clock.now()}ms；GET /health 查看状态，GET /audit 查看审计`,
  ''
].join('\n'));
