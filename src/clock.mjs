/**
 * 确定性时钟：本地演练中所有时刻都来自同一个时钟，便于回放与断言。
 */
export class Clock {
  #now;

  constructor(startMs = 0) {
    this.#now = startMs;
  }

  now() {
    return this.#now;
  }

  advance(ms) {
    if (!Number.isSafeInteger(ms) || ms < 0) {
      throw new Error('时钟只能向前推进非负整数毫秒');
    }
    this.#now += ms;
    return this.#now;
  }

  set(ms) {
    if (!Number.isSafeInteger(ms) || ms < this.#now) {
      throw new Error(`时钟不能回拨：当前 ${this.#now}，目标 ${ms}`);
    }
    this.#now = ms;
    return this.#now;
  }
}
