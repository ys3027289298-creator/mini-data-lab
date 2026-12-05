
// 读写分离：路由、复制延迟、一致性读、故障转移
export function pickReplica(replicas, { now, maxLag = 1000 } = {}) {
  const healthy = replicas.filter((r) => r.up && (now - r.lastSync) <= maxLag);
  if (!healthy.length) return null;
  // 选延迟最小的
  return healthy.reduce((a, b) => ((now - b.lastSync) < (now - a.lastSync) ? b : a));
}

// 一致性读：写完立刻读要走主库，否则可能读不到
export function needsPrimary({ justWrote, now, writeAt, windowMs = 500 } = {}) {
  if (!justWrote) return false;
  return now - writeAt < windowMs;
}

// 故障转移：主挂掉后提升延迟最小的从库
export function failover({ primaryUp, replicas, now }) {
  if (primaryUp) return { action: 'none' };
  const candidate = replicas.filter((r) => r.up).sort((a, b) => (now - a.lastSync) - (now - b.lastSync))[0];
  if (!candidate) return { action: 'unavailable' };
  return { action: 'promote', id: candidate.id, lag: now - candidate.lastSync };
}

// 延迟估算：从库落后多少毫秒，可用它算「读到旧数据的概率」
export function staleness(now, lastSync, writeRatePerSec) {
  const lagSec = Math.max(0, now - lastSync) / 1000;
  return { lagSec, probablyStale: lagSec * writeRatePerSec };
}

// ---------------------------------------------------------------------------
// 复制容量：写入速率上限由「可接受从库延迟」反推，而不是跑多快算多快
//
// 从库重放一批变更需要 batchSize / writeRowsPerSec 秒；
// 要让落后不超过 lagBudgetMs，就必须 batchSize ≤ writeRowsPerSec × 延迟预算。
// 写入还不能吃满重放能力：读流量跑在从库上，读占走的比例要先扣掉。
// ---------------------------------------------------------------------------
export function replicationCapacity({
  applyRowsPerSec,
  readReserve = 0.5,
  lagBudgetMs = 2000,
} = {}) {
  if (!(applyRowsPerSec > 0) || !(readReserve >= 0 && readReserve < 1) || !(lagBudgetMs > 0)) return null;
  const writeRowsPerSec = applyRowsPerSec * (1 - readReserve);
  return {
    applyRowsPerSec,
    readReserve,
    lagBudgetMs,
    writeRowsPerSec,
    // 一个延迟窗口内允许积压的最大行数，也就是单批突发的上限
    maxRowsInWindow: writeRowsPerSec * (lagBudgetMs / 1000),
  };
}

// 一批变更在从库上重放需要多久，以及是否超出延迟预算
export function replayLagMs(batchSize, capacity) {
  if (!capacity || !(batchSize >= 0)) return null;
  const replayMs = (batchSize / capacity.writeRowsPerSec) * 1000;
  return { replayMs, withinBudget: replayMs <= capacity.lagBudgetMs, budgetMs: capacity.lagBudgetMs };
}

// 反推速率上限：给定每秒重放能力和延迟预算，写入最多多少行每秒
export function rateCapFromLag({ applyRowsPerSec, readReserve = 0.5, lagBudgetMs = 2000 } = {}) {
  const cap = replicationCapacity({ applyRowsPerSec, readReserve, lagBudgetMs });
  return cap ? cap.writeRowsPerSec : null;
}
