import { CabinError, DenialReason } from './errors.mjs';

/**
 * 座席占用登记。身份绑定到“当前座席 + 行程凭据”，而不是最后连接的手机：
 * 蓝牙仍配对只产生蓝牙事件，不改变占用；换位必须显式登记。
 */
export class OccupancyRegistry {
  #trip;
  #vehicle;
  #seats = new Map();
  #personIndex = new Map();

  constructor(trip, vehicle) {
    this.#trip = trip;
    this.#vehicle = vehicle;
    for (const seat of vehicle.seats) {
      this.#seats.set(seat.id, { status: 'empty', occupant: null });
    }
    for (const person of trip.people) {
      this.#personIndex.set(person.id, person);
    }
  }

  get seatState() {
    return Object.fromEntries(this.#seats);
  }

  occupantAt(seatId) {
    return this.#requireSeat(seatId).occupant;
  }

  statusOf(seatId) {
    return this.#requireSeat(seatId).status;
  }

  findPerson(personId) {
    return this.#personIndex.get(personId) ?? null;
  }

  isOccupied(seatId) {
    return this.#requireSeat(seatId).status === 'occupied';
  }

  occupiedSeats() {
    return [...this.#seats.entries()]
      .filter(([, state]) => state.status === 'occupied')
      .map(([seatId, state]) => ({ seatId, occupant: state.occupant }));
  }

  /** 校验行程凭据；绑定乘员必须回到本人登记席，访客凭访客凭据入座。 */
  authenticate({ seatId, credential, personId = null, visitor = false }) {
    this.#requireSeat(seatId);
    if (visitor) {
      const expected = this.#trip.guestPasses?.[seatId];
      if (!expected || expected !== credential) {
        throw new CabinError(DenialReason.BAD_CREDENTIAL, `席别 ${seatId} 的访客凭据无效`);
      }
      return {
        personId: null,
        label: `访客@${seatId}`,
        visitor: true,
        credential,
        privateOutputs: [],
        consents: {}
      };
    }
    const person = personId ? this.#personIndex.get(personId) : null;
    if (!person || person.credential !== credential) {
      throw new CabinError(DenialReason.BAD_CREDENTIAL, '乘员凭据与行程登记不符');
    }
    if (person.boundSeat !== seatId) {
      throw new CabinError(DenialReason.BAD_CREDENTIAL,
        `${person.label} 的登记席为 ${person.boundSeat}，不能以绑定身份占用 ${seatId}；如需换座请使用访客凭据或调度换位`);
    }
    return {
      personId: person.id,
      label: person.label,
      visitor: false,
      credential,
      navOperator: Boolean(person.navOperator),
      privateOutputs: person.privateOutputs ?? [],
      consents: person.consents ?? {}
    };
  }

  seat(seatId, occupant) {
    const state = this.#requireSeat(seatId);
    if (state.status === 'occupied') {
      throw new CabinError(DenialReason.SEAT_OCCUPIED,
        `${seatId} 已被 ${state.occupant.label} 占用`, { occupant: state.occupant });
    }
    state.status = 'occupied';
    state.occupant = { ...occupant, seatId, since: occupant.since };
    return state.occupant;
  }

  leave(seatId) {
    const state = this.#requireSeat(seatId);
    if (state.status === 'empty') {
      throw new CabinError(DenialReason.SEAT_EMPTY, `${seatId} 当前无人`);
    }
    const previous = state.occupant;
    state.status = 'empty';
    state.occupant = null;
    return previous;
  }

  markTemporaryAway(seatId) {
    const state = this.#requireSeat(seatId);
    if (state.status !== 'occupied') {
      throw new CabinError(DenialReason.SEAT_EMPTY, `${seatId} 无人，无法标记临时离席`);
    }
    state.status = 'temporarily-away';
    return state.occupant;
  }

  /** 临时离席者本人凭同一凭据回到同一席。 */
  reoccupy(seatId, credential) {
    const state = this.#requireSeat(seatId);
    if (state.status !== 'temporarily-away') {
      throw new CabinError(DenialReason.SEAT_EMPTY, `${seatId} 不在临时离席状态`);
    }
    if (state.occupant.credential !== credential) {
      throw new CabinError(DenialReason.BAD_CREDENTIAL, '回座凭据与离席者不符');
    }
    state.status = 'occupied';
    return state.occupant;
  }

  /** 显式换位：两席必须都有人，身份随人移动，新席记录新的占用者。 */
  swapSeats(seatA, seatB) {
    const stateA = this.#requireSeat(seatA);
    const stateB = this.#requireSeat(seatB);
    if (stateA.status !== 'occupied' || stateB.status !== 'occupied') {
      throw new CabinError(DenialReason.SEAT_EMPTY, '换位要求两个座席都处于占用状态');
    }
    const occupantA = { ...stateA.occupant, seatId: seatB };
    const occupantB = { ...stateB.occupant, seatId: seatA };
    stateA.occupant = occupantB;
    stateB.occupant = occupantA;
    return { [seatA]: occupantB, [seatB]: occupantA };
  }

  /** 控制器重启后以持久化占用快照为准（重启不改变谁坐在哪）。 */
  reconcileFromSnapshot(snapshot) {
    for (const [seatId, state] of this.#seats) {
      const saved = snapshot[seatId];
      if (saved) {
        state.status = saved.status;
        state.occupant = saved.occupant ? { ...saved.occupant } : null;
      }
    }
  }

  #requireSeat(seatId) {
    const state = this.#seats.get(seatId);
    if (!state) {
      throw new CabinError(DenialReason.OUT_OF_REACH, `车型 ${this.#vehicle.vehicleModel} 不存在座席 ${seatId}`);
    }
    return state;
  }
}
