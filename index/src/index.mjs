
// 索引选择：代价估算、覆盖索引、选择度、维护开销
export function selectivity(distinct, total) {
  if (total <= 0) return -1;
  return distinct / total;
}

// 代价：全表扫是行数，走索引是「索引扫描 + 回表」，回表次数与命中行数成正比
export function estimateCost({ rows, matched, hasIndex, covering = false, indexHeight = 3 }) {
  const scan = rows;
  if (!hasIndex) return { plan: 'seq_scan', cost: scan };
  const back = covering ? 0 : matched;
  const cost = indexHeight + matched + back;
  return { plan: covering ? 'index_only' : 'index_scan', cost };
}

export function choosePlan(stats) {
  const idx = estimateCost({ ...stats, hasIndex: true });
  const seq = estimateCost({ ...stats, hasIndex: false });
  return idx.cost < seq.cost ? idx : seq;
}

// 维护开销：写多的表不该建太多索引，每个索引都要跟着写
export function writeAmplification(indexCount, writeRate) {
  if (indexCount < 0 || writeRate < 0) return -1;
  return writeRate * (1 + indexCount);
}
