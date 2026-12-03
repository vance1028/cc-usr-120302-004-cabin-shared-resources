import { readFileSync } from 'node:fs';

/**
 * 车型能力是纯数据：策略引擎不认识任何具体车型，只认识描述符。
 * 新加车型 = 新增一个 JSON 文件并通过本模块的结构校验。
 */

const REQUIRED_TOP = ['vehicleModel', 'layoutId', 'devices', 'seats', 'displays', 'outputs', 'routing'];

export function loadVehicle(file) {
  const descriptor = JSON.parse(readFileSync(file, 'utf8'));
  validateVehicle(descriptor);
  return descriptor;
}

export function validateVehicle(vehicle) {
  for (const key of REQUIRED_TOP) {
    if (vehicle[key] === undefined) {
      throw new Error(`车型描述符缺少字段：${key}`);
    }
  }
  const assertUnique = (list, field, label) => {
    const seen = new Set();
    for (const item of list) {
      if (!item[field] || seen.has(item[field])) {
        throw new Error(`${label}的 ${field} 缺失或重复：${item[field]}`);
      }
      seen.add(item[field]);
    }
  };
  assertUnique(vehicle.devices, 'id', '设备');
  assertUnique(vehicle.seats, 'id', '座席');
  assertUnique(vehicle.displays, 'id', '显示区');
  assertUnique(vehicle.outputs, 'id', '输出通道');

  const seatIds = new Set(vehicle.seats.map(seat => seat.id));
  const deviceIds = new Set(vehicle.devices.map(device => device.id));
  const outputIds = new Set(vehicle.outputs.map(output => output.id));
  const displayIds = new Set(vehicle.displays.map(display => display.id));

  for (const device of vehicle.devices) {
    for (const outputId of device.outputs ?? []) {
      if (!outputIds.has(outputId)) {
        throw new Error(`设备 ${device.id} 引用了不存在的输出 ${outputId}`);
      }
    }
    for (const displayId of device.displays ?? []) {
      if (!displayIds.has(displayId)) {
        throw new Error(`设备 ${device.id} 引用了不存在的显示区 ${displayId}`);
      }
    }
  }
  for (const output of vehicle.outputs) {
    if (!deviceIds.has(output.device)) {
      throw new Error(`输出 ${output.id} 所属设备 ${output.device} 不存在`);
    }
    const owner = vehicle.devices.find(device => device.id === output.device);
    if (!(owner.outputs ?? []).includes(output.id)) {
      throw new Error(`输出 ${output.id} 未登记在设备 ${output.device} 的 outputs 中`);
    }
    for (const seatId of output.seats) {
      if (!seatIds.has(seatId)) {
        throw new Error(`输出 ${output.id} 引用了不存在的座席 ${seatId}`);
      }
    }
    if (output.scope === 'private' && !output.exclusive) {
      throw new Error(`私人输出 ${output.id} 必须是独占通道`);
    }
  }
  for (const display of vehicle.displays) {
    if (!deviceIds.has(display.device)) {
      throw new Error(`显示区 ${display.id} 所属设备 ${display.device} 不存在`);
    }
    for (const seatId of display.seats) {
      if (!seatIds.has(seatId)) {
        throw new Error(`显示区 ${display.id} 引用了不存在的座席 ${seatId}`);
      }
    }
  }
  const candidates = vehicle.routing.navigation?.candidateOutputs ?? [];
  if (candidates.length === 0) {
    throw new Error('routing.navigation.candidateOutputs 至少需要一个候选输出');
  }
  for (const outputId of candidates) {
    if (!outputIds.has(outputId)) {
      throw new Error(`导航候选输出 ${outputId} 不存在`);
    }
  }
  for (const seat of vehicle.seats) {
    if (!seat.zone) {
      throw new Error(`座席 ${seat.id} 缺少 zone`);
    }
  }
}

export function getSeat(vehicle, seatId) {
  return vehicle.seats.find(seat => seat.id === seatId);
}

export function outputsReachableFromSeat(vehicle, seatId) {
  return vehicle.outputs.filter(output => output.seats.includes(seatId));
}

export function displaysReachableFromSeat(vehicle, seatId) {
  return vehicle.displays.filter(display => display.seats.includes(seatId));
}

export function findOutput(vehicle, outputId) {
  return vehicle.outputs.find(output => output.id === outputId) ?? null;
}

export function findDisplay(vehicle, displayId) {
  return vehicle.displays.find(display => display.id === displayId) ?? null;
}

/** 统一通道视图：显示区与输出都参与独占仲裁。 */
export function getChannel(vehicle, channelId) {
  const output = findOutput(vehicle, channelId);
  if (output) {
    return { kind: 'output', record: output, exclusive: Boolean(output.exclusive), device: output.device };
  }
  const display = findDisplay(vehicle, channelId);
  if (display) {
    return { kind: 'display', record: display, exclusive: true, device: display.device };
  }
  return null;
}

export function zoneOfSeat(vehicle, seatId) {
  return getSeat(vehicle, seatId)?.zone ?? null;
}

export function reachableChannelIds(vehicle, seatId) {
  return [
    ...outputsReachableFromSeat(vehicle, seatId).map(output => output.id),
    ...displaysReachableFromSeat(vehicle, seatId).map(display => display.id)
  ];
}
