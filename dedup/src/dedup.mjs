
// 去重：滑动窗口、布隆近似、精确集合
export function createWindow({ windowMs, now = () => Date.now() } = {}) {
  const items = new Map();
  return {
    // 窗口内重复返回 false，过期后可以再次出现
    accept(key) {
      const t = now();
      for (const [k, at] of items) if (t - at >= windowMs) items.delete(k);
      if (items.has(key)) return false;
      items.set(key, t);
      return true;
    },
    get size() { return items.size; },
  };
}

// 布隆过滤器：只会误判存在，不会误判不存在
export function createBloom({ bits = 64, hashes = 3 } = {}) {
  const buf = new Uint8Array(bits);
  const idxOf = (s, i) => {
    let h = 0x811c9dc5 ^ (i * 0x9e3779b9);
    const str = String(s);
    for (let j = 0; j < str.length; j++) { h ^= str.charCodeAt(j); h = Math.imul(h, 16777619) >>> 0; }
    return h % bits;
  };
  return {
    add(key) { for (let i = 0; i < hashes; i++) buf[idxOf(key, i)] = 1; },
    has(key) { for (let i = 0; i < hashes; i++) if (!buf[idxOf(key, i)]) return false; return true; },
    get fill() { return buf.reduce((a, b) => a + b, 0) / bits; },
  };
}

// 精确集合去重，内存占用与元素数成正比
export function dedupeExact(items, keyOf = (x) => x) {
  const seen = new Set();
  const kept = [];
  const dropped = [];
  for (const it of items) {
    const k = keyOf(it);
    if (seen.has(k)) dropped.push(it);
    else { seen.add(k); kept.push(it); }
  }
  return { kept, dropped };
}

// ============================================================================
// CDC 重放去重窗口
//
// 窗口不是拍脑袋的固定分钟数：W 必须 >= 一次崩溃恢复中重复键可能存活的
// 最大年龄 R_max（位点回退跨度 + 重启/重放开销 + 时钟偏差）。规划器把
// 「取整/安全余量导致的相对放大」作为硬约束，超过 20% 直接失败。
// ============================================================================

export function planReplayDedupWindow({
  maxReplayHorizonMs,
  safetyMargin = 0.05,
  roundToMs = 30_000,
  maxTolerance = 0.2,
} = {}) {
  const bound = Number(maxReplayHorizonMs);
  const margin = Number(safetyMargin);
  const round = Number(roundToMs);
  const tolerance = Number(maxTolerance);

  if (!Number.isFinite(bound) || bound <= 0) {
    throw new Error('maxReplayHorizonMs 必须是正数');
  }
  if (!Number.isFinite(margin) || margin < 0) {
    throw new Error('safetyMargin 不能为负');
  }
  if (!Number.isFinite(round) || round <= 0) {
    throw new Error('roundToMs 必须是正数');
  }
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new Error('maxTolerance 必须是非负数');
  }

  const rawWindowMs = bound * (1 + margin);
  const windowMs = Math.ceil(rawWindowMs / round) * round;
  const toleranceError = windowMs / bound - 1;

  if (toleranceError > tolerance + 1e-12) {
    throw new Error(
      `去重窗口 ${windowMs}ms 相对最大重放 horizon ${bound}ms 放大 ${(toleranceError * 100).toFixed(2)}%，超过两成约束`,
    );
  }

  return Object.freeze({
    maxReplayHorizonMs: bound,
    safetyMargin: margin,
    rawWindowMs,
    roundToMs: round,
    windowMs,
    toleranceError,
    withinTwoPct: toleranceError <= tolerance + 1e-12,
  });
}

// 本机固定种子事故仿真采用的保守标定包络；bench 会用随机 horizon 样本复核。
export const REPLAY_DEDUP_CALIBRATION = Object.freeze({
  scenario: 'binlog transaction-boundary replay after crash',
  maxCheckpointRollbackMs: 300_000,
  maxRecoveryOverheadMs: 25_000,
  maxClockSkewMs: 5_000,
  maxReplayHorizonMs: 330_000,
  safetyMargin: 0.05,
  roundToMs: 30_000,
  plan: planReplayDedupWindow({
    maxReplayHorizonMs: 330_000,
    safetyMargin: 0.05,
    roundToMs: 30_000,
  }),
});

export const REPLAY_DEDUP_WINDOW_MS = REPLAY_DEDUP_CALIBRATION.plan.windowMs; // 360000ms

// O(1) 键写入/查询的 TTL 去重账本。
// 与 createWindow 不同：accept 不会每次全量扫描；过期项在访问同键时惰性删除，
// 全量清理交给 purge(at)。时钟可注入，便于固定种子崩溃重放测试。
export function createReplayDedupWindow({
  windowMs = REPLAY_DEDUP_WINDOW_MS,
  now = () => Date.now(),
} = {}) {
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new Error('windowMs 必须是正数');
  }
  const entries = new Map(); // key -> { expiresAt }
  const stats = { hits: 0, misses: 0, expiredReaccepted: 0, purged: 0 };

  function purge(at = now()) {
    let removed = 0;
    for (const [key, record] of entries) {
      if (record.expiresAt <= at) {
        entries.delete(key);
        removed += 1;
      }
    }
    stats.purged += removed;
    return removed;
  }

  return {
    accept(key, at = now()) {
      const k = String(key);
      const t = Number(at);
      const old = entries.get(k);
      if (old) {
        if (old.expiresAt > t) {
          stats.hits += 1;
          return false;
        }
        entries.delete(k);
        stats.expiredReaccepted += 1;
      }
      entries.set(k, { expiresAt: t + windowMs });
      stats.misses += 1;
      return true;
    },
    has(key, at = now()) {
      const record = entries.get(String(key));
      return Boolean(record && record.expiresAt > Number(at));
    },
    purge,
    get size() { return entries.size; },
    get stats() { return { ...stats, size: entries.size }; },
  };
}
