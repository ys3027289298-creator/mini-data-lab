
// 默认代价参数：索引高度按三层 B 树估，随机回表按「一次随机页读相当于四行顺序读」估，
// 统计信息允许的最大漂移是两成。这三个数也是本模块给出的默认结论。
export const INDEX_POLICY = {
  indexHeight: 3,
  randomPagePenalty: 4,
  statsTolerance: 0.2,
};

// 列的选择度：不同值占全部行数的比例。这里衡量的是「这个字段有多少区分度」，
// 用来给字段排序、找主键候选；查询能否用上索引看的是下面 matchShare。
export function selectivity(distinct, total) {
  if (total <= 0) return -1;
  return distinct / total;
}

// 谓词的选择性：命中行数除以总行数。真正决定走不走索引的是这个数，
// 它由条件本身和数据的分布共同定出，不是字段的固有属性——
// 同一个 status 字段，值域从三个变成八个，「<>完成」的命中比例就从一成涨到八成。
export function matchShare(matched, total) {
  if (!(total > 0) || !(matched >= 0)) return -1;
  return Math.min(1, matched / total);
}

// 回表系数：索引只告诉优化器「行在哪」，命中一行还要去堆表取一次。
// 堆表按索引顺序聚簇时回表接近顺序读，记 1 行；随机回表更贵，默认记 4 行；
// 缓存命中把随机那一部分按比例摊薄，覆盖索引根本不回表。
export function estimateBackCoefficient({ clustered = false, covering = false, cacheHitRate = 0, randomPenalty = 4 } = {}) {
  if (covering) return 0;
  if (clustered) return 1;
  const p = Number.isFinite(randomPenalty) && randomPenalty >= 1 ? randomPenalty : 4;
  const hit = Number.isFinite(cacheHitRate) ? Math.min(1, Math.max(0, cacheHitRate)) : 0;
  return 1 + (p - 1) * (1 - hit);
}

// 代价：全表扫是行数，走索引是「索引扫描 + 回表」。
// 回表次数等于命中行数，每回一次表按 backCoefficient 行计。
// 默认 1 是保守假设（聚簇或缓存充分）；布局未知时先用 estimateBackCoefficient 估出来再传入。
export function estimateCost({ rows, matched, hasIndex, covering = false, indexHeight = 3, backCoefficient = 1 }) {
  const scan = rows;
  if (!hasIndex) return { plan: 'seq_scan', cost: scan };
  const back = covering ? 0 : matched * backCoefficient;
  const cost = indexHeight + matched + back;
  return { plan: covering ? 'index_only' : 'index_scan', cost };
}

// 选择性阈值：索引代价等于全扫代价时的命中比例。
// height + matched + matched * c = rows  =>  matched / rows = (rows - height) / (rows * (1 + c))
// 表很大时约等于 1/(1+c)：回表系数 1 时是 50%，随机回表系数 4 时是 20%。
export function selectivityThreshold({ rows, indexHeight = 3, backCoefficient = 1 } = {}) {
  if (!(rows > 0) || !(backCoefficient >= 0)) return -1;
  const breakEven = (rows - indexHeight) / (1 + backCoefficient);
  return Math.min(1, Math.max(0, breakEven / rows));
}

// 「不等于」的选择性：命中除该值以外的全部行，值占比越高越没得选
export function notEqualSelectivity(valueShare) {
  if (!(valueShare >= 0 && valueShare <= 1)) return -1;
  return 1 - valueShare;
}

// 建索引前先算选择性：命中比例高于阈值，索引既快不了又加重写入
export function shouldIndex({ rows, matchedShare, indexHeight = 3, backCoefficient = 1 } = {}) {
  if (!(matchedShare >= 0 && matchedShare <= 1)) return { ok: false, reason: 'bad_input' };
  const threshold = selectivityThreshold({ rows, indexHeight, backCoefficient });
  if (threshold < 0) return { ok: false, reason: 'bad_input' };
  return { ok: true, index: matchedShare < threshold, threshold, share: matchedShare };
}

export function choosePlan(stats) {
  const idx = estimateCost({ ...stats, hasIndex: true });
  const seq = estimateCost({ ...stats, hasIndex: false });
  // 平局走全扫：索引没有严格优势时不赌，同一输入永远得到同一结果
  return idx.cost < seq.cost ? idx : seq;
}

// 维护开销：写多的表不该建太多索引，每个索引都要跟着写
export function writeAmplification(indexCount, writeRate) {
  if (indexCount < 0 || writeRate < 0) return -1;
  return writeRate * (1 + indexCount);
}

// 统计信息：优化器按上次 ANALYZE 的快照估行数。
// changeRate 是每天变更行占全表的比例，ageDays 是快照年龄；
// 两者乘积是自上次分析以来的变更量，也是估偏幅度的大致量级。
// 超过 tolerance（默认两成）就该重新收集统计信息了。
export function statsDrift({ changeRate, ageDays, tolerance = 0.2 } = {}) {
  if (!(changeRate >= 0) || !(ageDays >= 0)) return { ok: false, reason: 'bad_input' };
  if (!(tolerance > 0)) return { ok: false, reason: 'bad_input' };
  const changed = changeRate * ageDays;
  return { ok: true, changed, error: changed, stale: changed > tolerance, tolerance };
}

// 刷新频率：两次 ANALYZE 之间最多攒下 tolerance 的变更，
// 间隔 = tolerance / changeRate（天）；变化快的表更新更勤。
export function statsRefreshInterval({ changeRate, tolerance = 0.2, dayMs = 86400000 } = {}) {
  if (!(changeRate >= 0) || !(tolerance > 0) || !(dayMs > 0)) return { ok: false, reason: 'bad_input' };
  if (changeRate === 0) return { ok: true, days: Infinity, ms: Infinity, perDay: 0 };
  const days = tolerance / changeRate;
  return { ok: true, days, ms: days * dayMs, perDay: 1 / days };
}

// 统计信息过期造成的误判：优化器只看得见统计信息里的估算命中数，
// 实际命中数是另一回事。两个计划各算一次，就能看出是不是估错了。
export function planFromEstimated({ rows, estimatedMatched, actualMatched, backCoefficient = 1, indexHeight = 3 } = {}) {
  if (!(rows > 0) || !(estimatedMatched >= 0) || !(actualMatched >= 0)) return { ok: false, reason: 'bad_input' };
  const est = estimatedMatched / rows;
  const act = actualMatched / rows;
  const estimated = choosePlan({ rows, matched: estimatedMatched, backCoefficient, indexHeight });
  const actual = choosePlan({ rows, matched: actualMatched, backCoefficient, indexHeight });
  return {
    ok: true,
    estimated,
    actual,
    // 按估算选的计划，拿到真实命中数后代价是多少
    costIfChosen: estimateCost({ rows, matched: actualMatched, hasIndex: estimated.plan !== 'seq_scan', backCoefficient, indexHeight }).cost,
    wrong: estimated.plan !== actual.plan,
    estimateError: act > 0 ? (est - act) / act : 0,
  };
}

// 优化对照：加索引改的是所有写入，改写查询只动这一条。
// 每个方案都算「查询耗时 queryMs」和「写入开销 writeCost」，加权求和后排序；
// 同分按查询耗时、写入开销、名字依次定序，保证两次排序结果一致。
export function rankOptimizations(options, { queryWeight = 1, writeWeight = 1 } = {}) {
  if (!Array.isArray(options)) return [];
  const qw = Number.isFinite(queryWeight) && queryWeight >= 0 ? queryWeight : 1;
  const ww = Number.isFinite(writeWeight) && writeWeight >= 0 ? writeWeight : 1;
  return options
    .filter((o) => o && Number.isFinite(o.queryMs) && Number.isFinite(o.writeCost) && o.queryMs >= 0 && o.writeCost >= 0)
    .map((o) => ({ ...o, total: o.queryMs * qw + o.writeCost * ww }))
    .sort((a, b) => a.total - b.total
      || a.queryMs - b.queryMs
      || a.writeCost - b.writeCost
      || String(a.name).localeCompare(String(b.name)));
}

export function pickOptimization(options, weights) {
  const ranked = rankOptimizations(options, weights);
  return ranked.length ? ranked[0] : null;
}
