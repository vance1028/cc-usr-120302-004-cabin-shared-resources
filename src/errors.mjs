/**
 * 服务拒绝与状态原因。App 与调度界面据此展示可读文案，不依赖字符串匹配。
 */
export const DenialReason = Object.freeze({
  UNKNOWN_TRIP: 'unknown-trip',
  BAD_CREDENTIAL: 'bad-credential',
  SEAT_OCCUPIED: 'seat-occupied',
  SEAT_EMPTY: 'seat-empty',
  OUT_OF_REACH: 'out-of-reach',
  SCOPE_DENIED: 'scope-denied',
  CONSENT_MISSING: 'consent-missing',
  EXCLUSIVE_BUSY: 'exclusive-busy',
  DEVICE_UNAVAILABLE: 'device-unavailable',
  RESERVED_CONTINUATION: 'reserved-continuation',
  TRIP_CLOSED: 'trip-closed',
  UNKNOWN_REQUEST: 'unknown-request',
  NAVIGATION_PROTECTED: 'navigation-protected'
});

export class CabinError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CabinError';
    this.code = code;
    this.details = details;
  }
}

/** 把异常规整成 App 可消费的拒绝结构，不抛出。 */
export function toDenial(error) {
  if (error instanceof CabinError) {
    return { code: error.code, message: error.message, details: error.details };
  }
  return { code: 'unexpected', message: error?.message ?? String(error), details: {} };
}
