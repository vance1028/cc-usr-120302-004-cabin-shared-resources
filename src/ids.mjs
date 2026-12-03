let seq = 0;

/** 域内标识，前缀标明实体类型，便于日志阅读。 */
export function nextId(prefix) {
  seq += 1;
  return `${prefix}-${String(seq).padStart(4, '0')}`;
}

/** 测试间重置序号，仅测试使用。 */
export function resetIdCounter(value = 0) {
  seq = value;
}
