
// 变更捕获：事件顺序、幂等、断点、延迟
export function createStream({ startLsn = 0 } = {}) {
  let lsn = startLsn;
  const seen = new Set();
  const out = [];
  return {
    emit(change) {
      // 同一变更可能被重复投递，按唯一键去重
      const key = change.key ?? `${change.table}:${change.id}:${change.op}`;
      if (seen.has(key)) return { ok: false, reason: 'duplicate' };
      seen.add(key);
      lsn++;
      out.push({ ...change, lsn });
      return { ok: true, lsn };
    },
    // 按 lsn 顺序投递，乱序到达的要先缓冲
    consume(fromLsn) {
      return out.filter((e) => e.lsn > fromLsn).sort((a, b) => a.lsn - b.lsn);
    },
    checkpoint() { return lsn; },
    get size() { return out.length; },
  };
}

// 顺序保证：同一个主键的变更必须按 lsn 递增应用，跨主键可并行
export function groupByKey(events) {
  const m = new Map();
  for (const e of events) {
    const k = e.key ?? e.id;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(e);
  }
  for (const list of m.values()) list.sort((a, b) => a.lsn - b.lsn);
  return m;
}

// 延迟：当前时间减事件时间，超过阈值要告警
export function lag(eventTime, now, { thresholdMs = 5000 } = {}) {
  const d = now - eventTime;
  return { lagMs: d, alert: d > thresholdMs };
}
