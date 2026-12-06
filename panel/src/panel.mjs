
// 监控面板：磁盘写满复盘的七条教训
// 取值口径、纵轴起点、采样粒度、分片加权、空点断开、告警同口径、方案权衡

// 一、桶内取值：均值会把陡直的增长削平，再叠加移动平均就看不到拐点。
// 看容量（单调累计量）取区间末值，看速率（脉冲量）取区间最大值。
export function bucketValue(values, { kind = 'capacity' } = {}) {
  const valid = values.filter((v) => v !== null && v !== undefined);
  if (!valid.length) return null; // 空桶返回 null，交给断点逻辑，不能当零
  if (kind === 'rate') return Math.max(...valid);
  return valid[valid.length - 1];
}

// 二、采样粒度跟着窗口走：六小时配五分钟只有 72 个点，装不下十分钟的故障。
// 粒度 = 窗口长度 / 目标点数，目标点数由屏幕宽度定出。
export function adaptiveStep(windowMs, { screenWidth = 1200, minPxPerPoint = 4, maxPoints } = {}) {
  const target = maxPoints ?? Math.floor(screenWidth / minPxPerPoint);
  if (!(windowMs > 0) || target <= 0) return 0;
  return Math.max(1, Math.ceil(windowMs / target));
}

// 三、纵轴起点：太字节级容量从零开始，百分之一的增长只有几个像素。
// 默认自适应数据范围；要看绝对量时切回从零。
export function yDomain(points, { startAtZero = false, pad = 0.05 } = {}) {
  const valid = points.filter((p) => p !== null && p !== undefined);
  if (!valid.length) return null;
  const min = Math.min(...valid);
  const max = Math.max(...valid);
  if (startAtZero || min === max) {
    // 常量序列也要给一个非零高度，否则上下界重合画不出线
    const top = min === max ? min + Math.abs(min || 1) : max;
    return [0, top];
  }
  const span = max - min;
  return [min - span * pad, max + span * pad];
}

// 四、分片合并：每片各自算均值，再把均值直接平均——点数不等时是错的。
// 必须按各片采样点数加权，权重就是每片的 n。
export function mergeShards(shards) {
  let n = 0, sum = 0, max = -Infinity, last = null;
  // 末值归属最新的片：调用方按时间有序传入，用最后一个非空片的 last
  for (const s of shards) {
    const cnt = s.n ?? (s.values ? s.values.length : 0);
    n += cnt;
    if (s.avg !== undefined) sum += s.avg * cnt;
    else if (s.sum !== undefined) sum += s.sum;
    if (s.max !== undefined) max = Math.max(max, s.max);
    if (s.last !== undefined && cnt > 0) last = s.last;
  }
  if (!n) return { n: 0, avg: null, max: null, last: null };
  return { n, avg: sum / n, max: max === -Infinity ? null : max, last };
}

// 五、空点断开：延迟上报的桶是空的。连成直线看起来像平稳，填零又像掉谷底，
// 两种错误方向相反。插入 null 让线断开，既不连线也不填零。
export function breakGaps(buckets) {
  return buckets.map((b) => ({
    t: b.t,
    v: b.values && b.values.length ? b.v : null,
  }));
}

// 六、统一计算管线：告警和展示必须吃同一份结果，不能各算一遍。
// 同口径下，图上看到拐点的时刻就是规则评估的同一批点。
export function metricSeries(points, { kind = 'capacity', stepMs } = {}) {
  if (!(stepMs > 0)) return [];
  const m = new Map();
  let first = Infinity, last = -Infinity;
  for (const p of points) {
    const k = Math.floor(p.t / stepMs) * stepMs;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(p.v);
    if (k < first) first = k;
    if (k > last) last = k;
  }
  if (!m.size) return [];
  // 时间轴上的空桶也要显式占一个 null 位，断点逻辑才有东西可断
  const out = [];
  for (let t = first; t <= last; t += stepMs) {
    const values = m.get(t) ?? [];
    out.push({ t, values, v: bucketValue(values, { kind }) });
  }
  return out;
}

// 在统一管线的输出上评估规则，展示层和告警层共用这一个入口
export function evaluateAlert(series, { limit, n = 1 } = {}) {
  let run = 0;
  for (let i = 0; i < series.length; i++) {
    // 空点不计入连续命中，也不能重置计数之外的任何状态
    run = series[i].v !== null && series[i].v >= limit ? run + 1 : 0;
    if (run >= n) return { triggered: true, at: series[i].t };
  }
  return { triggered: false };
}

// 七、两条路线的权衡：原始点直查 vs 多粒度预聚合。
// 粒度做细换来准确，代价在存储和查询延迟上，按这两个指标量化后挑一条。
export function strategyCost({ rawPoints, stepMs, windowMs, queryOverheadMs = 20 }) {
  // 原始点：扫描量随原始点数线性增长
  const rawScan = rawPoints;
  const rawLatency = queryOverheadMs + rawScan * 0.01;
  // 预聚合：每步一个桶，扫描量 = 窗口内桶数；存储多一份分粒度数据
  const buckets = Math.ceil(windowMs / stepMs);
  const preLatency = queryOverheadMs + buckets * 0.01;
  const preStorageExtra = buckets;
  return {
    raw: { scan: rawScan, latencyMs: rawLatency, storageExtra: 0 },
    preAggregate: { scan: buckets, latencyMs: preLatency, storageExtra: preStorageExtra },
    // 延迟收益抵不过额外存储时才选原始点
    pick: preLatency + preStorageExtra * 0.01 < rawLatency ? 'preAggregate' : 'raw',
  };
}
