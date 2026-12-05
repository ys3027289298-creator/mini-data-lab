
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
