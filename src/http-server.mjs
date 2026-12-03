import { createServer } from 'node:http';
import { URL } from 'node:url';
import { CabinError, toDenial } from './errors.mjs';

/**
 * 本地 HTTP 接口。所有写操作返回 App 三态视图：
 * lifecycle ∈ APPLIED/PENDING/UNCONFIRMED/PLAYING_CONFIRMED/DENIED/CANCELLED。
 */
export function startHttpServer(service, { port = 8137, host = '127.0.0.1' } = {}) {
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body, null, 2));
  };

  const readBody = req => new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new CabinError('bad-json', `请求体不是合法 JSON：${error.message}`));
      }
    });
    req.on('error', reject);
  });

  const routes = buildRoutes(service);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${host}:${port}`);
    const key = `${req.method} ${url.pathname}`;
    try {
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      const handler = routes[key];
      if (!handler) {
        return json(res, 404, { error: 'not-found', path: key });
      }
      const result = handler({ body, query: url.searchParams, url });
      if (result?.lifecycle === 'DENIED') {
        return json(res, 422, { error: result.denial, request: result });
      }
      return json(res, 200, result);
    } catch (error) {
      const denial = toDenial(error);
      return json(res, error.code === 'bad-json' ? 400 : 422, { error: denial });
    }
  });

  return new Promise(resolve => {
    server.listen(port, host, () =>
      resolve({ server, port: server.address().port, host }));
  });
}

function buildRoutes(service) {
  return {
    'GET /health': () => ({
      ok: true, trip: service.trip.id, vehicle: service.vehicle.vehicleModel,
      atMs: service.clock.now()
    }),
    'GET /capabilities': () => ({
      vehicleModel: service.vehicle.vehicleModel,
      layoutId: service.vehicle.layoutId,
      seats: service.vehicle.seats,
      displays: service.vehicle.displays,
      outputs: service.vehicle.outputs,
      routing: service.vehicle.routing
    }),
    'GET /occupancy': () => ({ seats: service.occupancyView() }),
    'POST /clock/advance': ({ body }) => ({ atMs: service.clock.advance(body.ms ?? 0) }),

    'POST /seats/join': ({ body }) => service.joinSeat(body),
    'POST /seats/leave': ({ body }) => service.leaveSeat(body),
    'POST /seats/swap': ({ body }) => service.swapSeats(body),
    'POST /seats/return': ({ body }) => service.resumeAfterReturn(body),
    'GET /seats/resumable': ({ query }) => service.resumableFor(
      query.get('seatId'), query.get('credential')),

    'POST /requests': ({ body }) => service.submitRequest(body),
    'GET /requests': () => ({ requests: service.listRequests() }),
    'GET /requests/detail': ({ query }) => service.requestView(query.get('requestId')),
    'POST /requests/cancel': ({ body }) => service.cancelRequest(body.requestId),
    'POST /playback/report': ({ body }) => service.reportPlayback(body),

    'POST /frames': ({ body }) => service.ingestFrame(body),
    'POST /devices/restart': ({ body }) => {
      const envelope = {
        deliveryId: `http-restart-${service.clock.now()}`,
        receivedAtMs: service.clock.now(),
        frame: {
          source: service.vehicle.devices.find(d => d.id === body.deviceId)?.frameSource ?? body.deviceId,
          boot: 0,
          seq: Date.now(),
          kind: 'controller-restart',
          observedAtMs: service.clock.now(),
          payload: { device: body.deviceId, knownApplied: [] }
        }
      };
      return service.ingestFrame(envelope);
    },

    'GET /sessions': () => ({ sessions: service.listSessions() }),
    'GET /continuations': () => ({ continuations: service.listContinuations() }),
    'GET /locks': () => ({ locks: service.lockView() }),
    'GET /devices': () => ({ devices: service.deviceView() }),
    'GET /audit': () => service.audit()
  };
}
