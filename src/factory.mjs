import { loadVehicle } from './capabilities.mjs';
import { readFileSync } from 'node:fs';
import { CabinService } from './cabin-service.mjs';
import { Clock } from './clock.mjs';

/** 从车型与行程资料文件装配一个本地可演练的座舱服务。 */
export function createService({ vehicleFile, tripFile, startMs = 0 }) {
  const vehicle = loadVehicle(vehicleFile);
  const trip = JSON.parse(readFileSync(tripFile, 'utf8'));
  if (vehicle.vehicleModel !== trip.vehicleModel) {
    throw new Error(`车型 ${vehicle.vehicleModel} 与行程登记的 ${trip.vehicleModel} 不一致`);
  }
  if (vehicle.layoutId !== trip.layoutId) {
    throw new Error(`布局 ${vehicle.layoutId} 与行程登记的 ${trip.layoutId} 不一致`);
  }
  const clock = new Clock(startMs);
  const service = new CabinService({ vehicle, trip, clock });
  return { service, vehicle, trip, clock };
}
