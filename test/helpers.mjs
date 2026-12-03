import { createService } from '../src/factory.mjs';

const urls = {
  suv: {
    vehicle: new URL('../fixtures/vehicles/family-suv.json', import.meta.url),
    trip: new URL('../fixtures/trips/trip-39.json', import.meta.url)
  },
  shuttle: {
    vehicle: new URL('../fixtures/vehicles/shuttle-van.json', import.meta.url),
    trip: new URL('../fixtures/trips/trip-77.json', import.meta.url)
  },
  mini: {
    vehicle: new URL('../fixtures/vehicles/mini-ev-coupe.json', import.meta.url),
    trip: new URL('../fixtures/trips/trip-88.json', import.meta.url)
  }
};

export function buildService(which = 'suv') {
  const { service, clock } = createService({
    vehicleFile: urls[which].vehicle,
    tripFile: urls[which].trip
  });
  return { service, clock, trip: service.trip, vehicle: service.vehicle };
}

export function cred(trip, personId) {
  return trip.people.find(p => p.id === personId).credential;
}

export function seatAll(service, trip, entries) {
  for (const { seat, person } of entries) {
    service.joinSeat({ seatId: seat, personId: person, credential: cred(trip, person) });
  }
}
