
// 备份：全量/增量、保留策略、恢复点目标
export function planBackups({ days, fullEvery = 7, startDay = 0 }) {
  const out = [];
  for (let d = 0; d < days; d++) {
    const isFull = (d + startDay) % fullEvery === 0;
    out.push({ day: d, type: isFull ? 'full' : 'incr' });
  }
  return out;
}

// 恢复点：从最近的全量开始，叠加后续增量，顺序不能乱
export function restoreChain(backups, targetDay) {
  const upto = backups.filter((b) => b.day <= targetDay);
  let lastFull = -1;
  for (let i = upto.length - 1; i >= 0; i--) if (upto[i].type === 'full') { lastFull = i; break; }
  if (lastFull < 0) return { ok: false, reason: 'no_full' };
  return { ok: true, chain: upto.slice(lastFull) };
}

// 保留策略：保留最近 N 个全量，其余按周期删
export function retention(backups, { keepFull = 2, keepDays = 14 } = {}) {
  const fulls = backups.filter((b) => b.type === 'full');
  const keepFullSet = new Set(fulls.slice(-keepFull).map((b) => b.day));
  const maxDay = backups.length ? Math.max(...backups.map((b) => b.day)) : 0;
  return backups.filter((b) => keepFullSet.has(b.day) || maxDay - b.day < keepDays);
}

// RPO：两次备份之间的最大数据丢失窗口
export function rpoHours(intervalHours) {
  if (!(intervalHours > 0)) return -1;
  return intervalHours;
}
