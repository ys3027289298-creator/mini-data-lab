
// 清理压缩：碎片率、阈值、在线整理、阻塞时间估算
export function fragmentation(deadRows, totalRows) {
  if (totalRows <= 0) return -1;
  return deadRows / totalRows;
}

// 该不该整理：碎片率高且空间浪费超过阈值才值得，否则白费 IO
export function shouldVacuum(deadRows, totalRows, { fragThreshold = 0.2, minDeadRows = 1000 } = {}) {
  const f = fragmentation(deadRows, totalRows);
  if (f < 0) return { ok: false, reason: 'bad_input' };
  if (deadRows < minDeadRows) return { ok: false, reason: 'too_few' , frag: f };
  return { ok: f >= fragThreshold, frag: f };
}

// 阻塞时间：整理要重写存活行，时间与存活行数成正比
export function estimateBlockMs(liveRows, { rowsPerMs = 10 } = {}) {
  if (liveRows < 0 || rowsPerMs <= 0) return -1;
  return Math.ceil(liveRows / rowsPerMs);
}

// 分批整理：按耗时上限切段，避免一次锁太久
export function planBatches(liveRows, { maxMsPerBatch = 1000, rowsPerMs = 10 } = {}) {
  if (liveRows <= 0) return [];
  const perBatch = Math.max(1, Math.floor(maxMsPerBatch * rowsPerMs));
  const out = [];
  for (let i = 0; i < liveRows; i += perBatch) out.push({ from: i, size: Math.min(perBatch, liveRows - i) });
  return out;
}
